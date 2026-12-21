/** Implementation refusals for unreadable plans and repair locks on both hosts. */
import { expect, test } from "bun:test"
import { mkdir, readFile, rename, utimes, writeFile } from "node:fs/promises"
import {
  MAIN_CHAT,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { SELF_REPAIR_REASON, writeAutoResumeMarker } from "@makina/core/backgroundRun.ts"
import {
  loadCheckpoint,
  saveCheckpoint,
  selfRepairLockPath,
  slugDir,
} from "@makina/core/checkpoint.ts"
import { acquireAdmissionLock } from "@makina/core/checkpointLock.ts"
import { stopRequested } from "@makina/core/checkpointStop.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { liveModes } from "@makina/core/modeControl.ts"
import { noop } from "@makina/core/noop.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import { startAutoImplement, startAutoModeInBackground } from "@makina/core/pluginAutoImplement.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { MAX_JUDGED_SELF_REPAIRS } from "@makina/core/selfRepair.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { resumeRepair, supervisionOf } from "@makina/core/test/pluginSelfRepairFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { Hosted } from "./parityHosts.ts"

const UNREADABLE_PLANS = "published plans unreadable: a state path is not a directory"
const READ_FAILURE = "Makina auto mode ended after 1 plan attempted."

async function replacePlansWithFile(root: string): Promise<void> {
  const plans = plansDirPath(root)
  await rename(plans, `${plans}-saved`)
  await writeFile(plans, "this is a file, not a plan directory")
}

/** Continue auto mode from a settled run, with the plans listing becoming unreadable. */
async function backgroundNotice(
  host: Hosted,
  ending: RunEnding,
  failAfterSelection: boolean,
): Promise<string | undefined> {
  if (!failAfterSelection) {
    await replacePlansWithFile(host.root)
  }
  const lifetime = new PluginLifetime()
  const notices: string[] = []
  const api: SessionApi = {
    ...host.api,
    synthetic: async (input) => {
      const text = String(input.description)
      notices.push(text)
      if (failAfterSelection && text.includes("choose the next one")) {
        await replacePlansWithFile(host.root)
      }
      await host.api.synthetic?.(input)
    },
  }
  try {
    startAutoModeInBackground(
      {
        ...supervisionOf(lifetime, () => Promise.reject(new Error("unexpected repair"))),
        api,
        log: noop,
        toolCalling: "code-mode",
        onTaskStage: undefined,
        keepRunLocationLoaded: undefined,
      },
      { root: host.root, sessionId: MAIN_CHAT },
      { slug: PLAN_SLUG, ending: Promise.resolve(ending), visited: new Set() },
    )
    await within(lifetime.settled(), "auto mode read failure", STEP_WAIT_MS)
    return notices.at(-1)
  } finally {
    lifetime.end()
  }
}

function autoModeListingScenarios(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
  implement: (host: Hosted) => Promise<string>,
): void {
  test(
    "auto mode refuses a bare implement when the published plans cannot be listed",
    async () => {
      const host = await hostFor(hostName, true)
      const head = await revParse(host.root, "HEAD")
      await replacePlansWithFile(host.root)
      const notice = await implement(host)
      expect(notice).toContain(
        `Makina auto mode refused: could not read the plans: ${UNREADABLE_PLANS}`,
      )
      expect(notice).not.toContain("No unfinished plan")
      expect(host.calls.creates).toBe(0)
      expect(await revParse(host.root, "HEAD")).toBe(head)
      expect(await liveModes(host.root)).toEqual([])
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test.each([
    ["next selection", "landed", false, READ_FAILURE],
    ["final count", "landed", true, READ_FAILURE],
    [
      "a provider halt",
      "halted",
      false,
      `Makina auto mode aborted: the provider rejected the automatic repair of ${PLAN_SLUG}`,
    ],
  ] as const)(
    "auto mode reports unreadable published plans at %s",
    async (_when, ending, failAfterSelection, prefix) => {
      const host = await hostFor(hostName, true)
      const head = await revParse(host.root, "HEAD")
      const notice = await backgroundNotice(host, ending, failAfterSelection)
      expect(notice).toStartWith(prefix)
      expect(notice).toContain(UNREADABLE_PLANS)
      expect(notice).not.toContain("no unfinished plan is left")
      expect(host.calls.creates).toBe(0)
      expect(await revParse(host.root, "HEAD")).toBe(head)
      expect(await liveModes(host.root)).toEqual([])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function exhaustedRepair(makeHost: () => Promise<Hosted>): void {
  test.each([
    ["a spent repair budget", 0, "Last blocker: final gate failed"],
    ["a fatal host fault", 1, "ENOSPC"],
    ["a failed final repair", 1, "Last blocker: the repair did not close: compiler unavailable"],
  ] as const)(
    "a reload stops recovery on %s and reports the blocker",
    async (cause, expectedRepairs, diagnostic) => {
      const host = await makeHost()
      const { root, api } = host
      const failureReason = "final gate failed"
      const checkpoint = baseCheckpoint(root, {
        slug: PLAN_SLUG,
        planDir: PLAN_RECORD,
        phase: "failed",
        [INVOKING_SESSION_ID_KEY]: MAIN_CHAT,
        failureReason,
      })
      await saveCheckpoint(root, checkpoint)
      writeAutoResumeMarker(root, PLAN_SLUG, {
        at: Date.now(),
        attempts: 1,
        reason: SELF_REPAIR_REASON,
        repairBudget: { judged: MAX_JUDGED_SELF_REPAIRS - expectedRepairs, remaining: 1 },
      })
      const lifetime = new PluginLifetime()
      let repairs = 0
      const supervision = supervisionOf(lifetime, () => {
        repairs += 1
        if (cause === "a failed final repair") {
          return Promise.reject(new Error("compiler unavailable"))
        }
        return Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
      })
      try {
        await resumeRepair(supervision, { root, api, slug: PLAN_SLUG, currentSessionId: MAIN_CHAT })
        expect(repairs).toBe(expectedRepairs)
        expect(host.mainChat().at(-1)?.text).toContain(diagnostic)
        expect(await stopRequested(root, PLAN_SLUG)).toBe(true)
        expect(await loadCheckpoint(root, PLAN_SLUG)).toEqual(checkpoint)
      } finally {
        lifetime.end()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function admissionScenarios(
  makeHost: () => Promise<Hosted>,
  start: (host: Hosted) => Promise<string>,
): void {
  competingAdmission(makeHost)
  exhaustedRepair(makeHost)
  test(
    "a named start reports an unverifiable repair lock and leaves the plan untouched",
    async () => {
      const host = await makeHost()
      const { root } = host
      const before = await revParse(root, "HEAD")
      const lock = selfRepairLockPath(root, PLAN_SLUG)
      await mkdir(slugDir(root, PLAN_SLUG), { recursive: true })
      await writeFile(lock, "{broken")
      await utimes(lock, 0, 0)
      const notice = await start(host)
      expect(notice).toContain(`cannot verify the automatic repair lock for ${PLAN_RECORD}`)
      expect(notice).toContain(`cannot parse owner of ${lock}`)
      expect(notice).not.toContain("is repairing")
      expect(await readFile(lock, "utf8")).toBe("{broken")
      expect(await loadCheckpoint(root, PLAN_SLUG)).toBeUndefined()
      expect(await revParse(root, "HEAD")).toBe(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function competingAdmission(makeHost: () => Promise<Hosted>): void {
  test(
    "auto mode still leaves a plan unattempted when a competing admission wins while its notice is pending",
    async () => {
      const host = await makeHost()
      const before = await revParse(host.root, "HEAD")
      const lifetime = new PluginLifetime()
      const notices: string[] = []
      let release: (() => Promise<void>) | undefined
      const pending = Promise.withResolvers<unknown>()
      let noticeSignal: AbortSignal | undefined
      const api: SessionApi = {
        ...host.api,
        synthetic: async (input, options) => {
          const text = String(input.description)
          notices.push(text)
          if (text.includes(`implementing ${PLAN_SLUG}.`)) {
            release = await acquireAdmissionLock(host.root, PLAN_SLUG)
            noticeSignal = options?.signal
            return pending.promise
          }
          return host.api.synthetic?.(input)
        },
      }
      try {
        const result = await startAutoImplement(
          {
            ...supervisionOf(lifetime, () => Promise.reject(new Error("unexpected repair"))),
            api,
            log: noop,
            toolCalling: "code-mode",
            onTaskStage: undefined,
            keepRunLocationLoaded: undefined,
          },
          { root: host.root, sessionId: MAIN_CHAT },
        )
        expect(result.started).toBe(true)
        await within(lifetime.settled(), "auto mode contention", STEP_WAIT_MS)
        expect(notices.at(-1)).toContain(`0 plans attempted. ${PLAN_SLUG} is waiting`)
        expect(notices.at(-1)).toContain("already being admitted")
        expect(noticeSignal?.aborted).toBe(true)
        expect(host.calls.creates).toBe(0)
        expect(await revParse(host.root, "HEAD")).toBe(before)
      } finally {
        pending.resolve({})
        lifetime.end()
        await release?.()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { admissionScenarios, autoModeListingScenarios }
