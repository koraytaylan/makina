/** The parity suite's typed commands: what a person is told by shared slash commands on each host. */
import { expect, test } from "bun:test"
import { runHostCommand } from "@makina/claude/commands.ts"
import { createClaudeHost } from "@makina/claude/host.ts"
import { engineConfig } from "@makina/claude/test/claudeLifecycleFixtures.ts"
import {
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { loadCheckpoint, saveCheckpoint, taskState } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequested } from "@makina/core/checkpointStop.ts"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_EXAMPLE_ARGUMENT,
  WATCH_COMMAND_TEXT,
  WATCH_STATUS_ARGUMENT,
  WATCH_STOP_ARGUMENT,
} from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { registerLiveTaskRetry } from "@makina/core/liveTaskRetry.ts"
import { noop } from "@makina/core/noop.ts"
import { actionSteps, ITEM_TRACKER_FLAG } from "@makina/core/nowAction.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { MAX_RETRIES_PER_FAILURE, recordRetry } from "@makina/core/taskRetryHistory.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { githubLines } from "@makina/core/test/factoryDeliveryFixture.ts"
import type { FakeGithub } from "@makina/core/test/fakeGithub.ts"
import { admittedIssue, LABEL } from "@makina/core/test/intakeFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { writeSettings } from "@makina/core/test/watchToolFixture.ts"
import { WATCH_NAME } from "@makina/core/watchSession.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"
import { admissionScenarios, autoModeListingScenarios } from "./parityAutoMode.ts"
import type { Hosted } from "./parityHosts.ts"
import { itemCommandScenarios } from "./parityItemCommands.ts"
import { watchResumeScenarios } from "./parityWatchResume.ts"

/** The one task of the parity plan. */
const TASK = "add-math-functions"
const APPROVAL_REFUSAL_PATTERN = /did not run|failed|refused/u

/**
 * What the person is told by a typed `/makina-retry-task <args>` on `host`: OpenCode's notices in the
 * conversation, and the second host's reply, which its mod shows. Both are one text.
 */
async function toldBy(host: Hosted, name: string, args: string, waitFor?: string): Promise<string> {
  if (host.name !== OPENCODE) {
    const { host: made, commands } = createClaudeHost(engineConfig(host.root, MAIN_CHAT))
    const unload = await withStateHome("parity-command-", () => startMakina(made, { log: noop }))
    try {
      const result = await runHostCommand(
        { projectDir: host.root, sessionId: MAIN_CHAT, commands },
        name,
        args,
      )
      if (result.ok) {
        return result.text
      }
      return result.message
    } finally {
      await unload()
    }
  }
  const notices: string[] = []
  const outcome = Promise.withResolvers<void>()
  const noticing: SessionApi = {
    ...host.api,
    synthetic: (input) => {
      const text = String(input.description)
      notices.push(text)
      if (waitFor && text.includes(waitFor)) {
        outcome.resolve()
      }
      return host.api.synthetic?.(input) ?? Promise.resolve()
    },
  }
  const { host: made, commands } = makinaHost(noticing, host.root)
  const unload = await withStateHome("parity-command-", () => startMakina(made, { log: noop }))
  let text = `/${name}`
  if (args !== "") {
    text = `/${name} ${args}`
  }
  try {
    await commands.get(name)?.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text },
      delivery: "steer",
    } as never)
    if (waitFor) {
      await within(outcome.promise, waitFor, STEP_WAIT_MS)
    }
  } finally {
    await unload()
  }
  return notices.join("\n")
}

/** The retry of one failed task, which both hosts answer in the same words. */
function retryScenarios(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  test(
    "a live run takes a failed task back and the person is told so in the same words",
    async () => {
      const host = await hostFor(hostName, true)
      const asked: string[] = []
      const release = await registerLiveTaskRetry(host.root, PLAN_SLUG, (taskId) => {
        asked.push(taskId)
        return Promise.resolve("retried")
      })
      try {
        expect(await toldBy(host, RETRY_TASK_COMMAND_NAME, `1 ${TASK}`)).toBe(
          `Retrying ${TASK} of ${PLAN_SLUG} in its live run with a fresh budget.`,
        )
      } finally {
        release()
      }
      expect(asked).toEqual([TASK])
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a task that has not failed is refused in the same words, and the plan record is left as it was",
    async () => {
      const host = await hostFor(hostName, true)
      const before = await Bun.file(`${host.root}/${PLAN_RECORD}/STATUS.md`).text()
      expect(await toldBy(host, RETRY_TASK_COMMAND_NAME, `1 ${TASK}`)).toBe(
        `Task ${TASK} of ${PLAN_SLUG} has not failed; nothing was retried.`,
      )
      expect(await Bun.file(`${host.root}/${PLAN_RECORD}/STATUS.md`).text()).toBe(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a spent saved retry is refused with repair guidance and leaves the checkpoint unchanged",
    async () => {
      const host = await hostFor(hostName, true)
      const checkpoint = baseCheckpoint(host.root, { slug: PLAN_SLUG, planDir: PLAN_RECORD })
      const task = taskState(checkpoint, TASK)
      task.stage = "failed"
      task.failureReason = "same gate failure"
      for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
        recordRetry(task)
      }
      await saveCheckpoint(host.root, checkpoint)
      const before = await loadCheckpoint(host.root, PLAN_SLUG)
      expect(await toldBy(host, RETRY_TASK_COMMAND_NAME, `1 ${TASK}`)).toBe(
        `Task ${TASK} of ${PLAN_SLUG} was not retried: the same failure has already been retried ${MAX_RETRIES_PER_FAILURE} times without a change to its cause. Run /${REPAIR_COMMAND_NAME} ${PLAN_SLUG} and describe what needs to change.`,
      )
      expect(await loadCheckpoint(host.root, PLAN_SLUG)).toEqual(before)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Shared /makina-watch parity scenario across both hosts. */
function watchCommandScenario(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  test(
    "/makina-watch status and stop report when no watch is running",
    async () => {
      const host = await hostFor(hostName, true)
      expect(await toldBy(host, WATCH_COMMAND_TEXT.name, WATCH_STATUS_ARGUMENT)).toStartWith(
        `${WATCH_NAME}: off.`,
      )
      expect(await toldBy(host, WATCH_COMMAND_TEXT.name, WATCH_STOP_ARGUMENT)).toBe(
        "No watch is running for this repository.",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Shared /makina-stop-plan parity scenario across both hosts. */
function stopPlanCommandScenario(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  test(
    "/makina-stop-plan validates usage, refuses idle plans, and requests stop for live runs",
    async () => {
      const host = await hostFor(hostName, true)
      const usage = await toldBy(host, STOP_PLAN_COMMAND_TEXT.name, "")
      expect(usage).toContain(`Usage: /${STOP_PLAN_COMMAND_TEXT.name}`)
      expect(usage).toContain(STOP_PLAN_EXAMPLE_ARGUMENT)
      expect(await stopRequested(host.root, PLAN_SLUG)).toBe(false)

      const idleRefusal = await toldBy(host, STOP_PLAN_COMMAND_TEXT.name, "1")
      expect(idleRefusal).not.toContain("Stop requested for")
      expect(await stopRequested(host.root, PLAN_SLUG)).toBe(false)

      const release = await acquireLock(host.root, PLAN_SLUG)
      try {
        const stopped = await toldBy(host, STOP_PLAN_COMMAND_TEXT.name, "1")
        expect(stopped).toStartWith(`Stop requested for ${PLAN_SLUG}:`)
        expect(stopped).toEndWith("landed work is preserved.")
        expect(await stopRequested(host.root, PLAN_SLUG)).toBe(true)
      } finally {
        await release()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Shared /makina-approve read-only refusal parity scenario across both hosts. */
function approveCommandScenario(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  test(
    "/makina-approve refuses read-only when no planning branches exist and leaves HEAD unchanged",
    async () => {
      const host = await hostFor(hostName, true)
      const headBefore = await revParse(host.root, "HEAD")
      const bare = await toldBy(host, APPROVE_COMMAND_NAME, "")
      expect(bare).toMatch(APPROVAL_REFUSAL_PATTERN)
      expect(bare).toContain("select one planning branch: none available")

      const missing = await toldBy(host, APPROVE_COMMAND_NAME, "nonexistent")
      expect(missing).toMatch(APPROVAL_REFUSAL_PATTERN)
      expect(missing).toContain("nonexistent")
      expect(await revParse(host.root, "HEAD")).toBe(headBefore)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Shared slash command outcomes for /makina-watch, /makina-stop-plan, and /makina-approve across both hosts. */
function commandScenarios(
  hostName: string,
  hostFor: (name: string, proof: boolean) => Promise<Hosted>,
): void {
  autoModeListingScenarios(hostName, hostFor, (host) => toldBy(host, IMPLEMENT_COMMAND_NAME, ""))
  admissionScenarios(
    () => hostFor(hostName, true),
    (host) => toldBy(host, IMPLEMENT_COMMAND_NAME, PLAN_SLUG, "refused to start"),
  )
  itemCommandScenarios(() => hostFor(hostName, true), toldBy)
  watchCommandScenario(hostName, hostFor)
  watchResumeScenarios(() => hostFor(hostName, true))
  stopPlanCommandScenario(hostName, hostFor)
  approveCommandScenario(hostName, hostFor)
}

/** Confirm an item of the first tracker and switch to the second before the host admits it. */
async function confirmedItem(host: Hosted, first: FakeGithub, second: FakeGithub) {
  const settings = (url: string) =>
    writeSettings(
      host.root,
      ...githubLines(url),
      "[source]",
      'kind = "github"',
      'approve = "manual"',
      `labels = ["${LABEL}"]`,
    )
  const key = admittedIssue(first, "First issue")
  const other = admittedIssue(second, "Other issue")
  await settings(first.url)
  const view = await loadNowView(host.root)
  const next = view.quiet.find((section) => section.id === "next")
  if (next?.kind !== "rows") {
    throw new Error("No next items")
  }
  const item = next.rows.find((row) => row.item === String(key))
  const take = item?.actions.find((action) => action.kind === "item")
  const steps = required(actionSteps(required(take, "take it")), "item confirmation")
  const choice = required(steps.choices[0], "confirmed command")
  await settings(second.url)
  const run = (args = choice.args) => toldBy(host, choice.name, args)
  const malformed = `${ITEM_TRACKER_FLAG} invalid ${key}`
  return { key, other, question: steps.question, run, malformed }
}

export { commandScenarios, confirmedItem, retryScenarios }
