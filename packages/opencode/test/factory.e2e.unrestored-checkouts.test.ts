import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, runLockPath } from "@makina/core/checkpoint.ts"
import { noop } from "@makina/core/noop.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { TASK_FILE } from "./factoryE2eConsultation.ts"
import {
  addNotice,
  correctionSessions,
  failingPlanTier,
  NOTICE_GATE,
  planBranchSubjects,
  planCheckout,
} from "./factoryE2eCorrectionHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PREFLIGHT_MILESTONE,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch } from "./factoryE2eTaskHelpers.ts"
import {
  everCommitted,
  keptOfCorrection,
  leaveStrayFile,
  NOTHING_KEPT,
  PLAN_BRANCH,
  rejectCorrection,
  runUnrestorable,
  runWithoutRestore,
  STRAY_FILE,
} from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

/** The subject of the commit a plan gate correction is reviewed as. */
const CORRECTION_SUBJECT = "fix: correct the plan tree for its failing plan gates"

/** A pid no process has: past the highest pid Linux and macOS give out. */
const DEAD_PID = 4_194_305

test(
  "a correction reviewer's edit the host cannot undo fails the run, starts no further correction and stays out of every commit of the plan branch, in that run and in the next",
  async () => {
    let reviews = 0
    const h: Harness = await failingPlanTier("unrestored-correction-review", {
      integrationFix: () => addNotice(h),
      integration: async () => {
        reviews += 1
        if (reviews > 1) {
          return rejectCorrection()
        }
        await leaveStrayFile(planCheckout(h))
        return verdictReply("ACCEPT")
      },
    })
    h.config.gateCorrections = 1
    await expect(runUnrestorable(h)).rejects.toThrow(
      "Read-only correction reviewer changed the plan checkout; its review is invalid; the host could not return the plan checkout to the tree the gates judged, so it is left as found and nothing more is committed in it",
    )
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(await everCommitted(h, PLAN_BRANCH)).not.toContain(STRAY_FILE)
    expect(await Bun.file(join(planCheckout(h), STRAY_FILE)).exists()).toBe(true)
    // The next run discards what the first left before it judges the plan, and keeps no correction of its own.
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(h.logs).toContainEqual(expect.stringContaining(`${PLAN_BRANCH} is back at`))
    expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a rejected correction the host cannot remove from the plan branch is removed by the next run, which never lands it",
  async () => {
    const h: Harness = await failingPlanTier("unrestored-correction-commit", {
      integrationFix: () => addNotice(h),
      integration: rejectCorrection,
    })
    h.config.gateCorrections = 1
    await expect(runWithoutRestore(h)).rejects.toThrow("independent review rejected the correction")
    expect((await planBranchSubjects(h))[0]).toBe(CORRECTION_SUBJECT)
    // The plan gates would pass on the rejected correction: only its removal keeps it from landing.
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop that coincides with a correction reviewer's edit the host cannot undo leaves nothing of it for the next run to commit",
  async () => {
    let reviews = 0
    const h: Harness = await failingPlanTier("unrestored-correction-stopped", {
      integrationFix: () => addNotice(h),
      integration: async () => {
        reviews += 1
        if (reviews > 1) {
          return rejectCorrection()
        }
        await leaveStrayFile(planCheckout(h))
        return interruptedByKillSwitch(h.root)
      },
    })
    h.config.gateCorrections = 1
    expect(await runUnrestorable(h)).toStartWith("stopped safely")
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        "plan gates: the host could not return the plan checkout to the tree the gates judged, so it is left as found and nothing more is committed in it",
      ),
    )
    expect(await Bun.file(join(planCheckout(h), STRAY_FILE)).exists()).toBe(true)
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a host process that ends while a correction's reviewer is judging leaves a correction the next run removes before its readiness proof and its gates judge the plan",
  async () => {
    let reviews = 0
    const proved: string[] = []
    const judging = Promise.withResolvers<void>()
    const host = new AbortController()
    const ended = new Promise<never>((_resolve, reject) => {
      host.signal.addEventListener("abort", () => reject(new Error("the host process ended")))
    })
    const h: Harness = await harness(
      "unrestored-correction-crash",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: () => addNotice(h),
        integration: () => {
          reviews += 1
          if (reviews > 1) {
            return rejectCorrection()
          }
          judging.resolve()
          // The host process ends here: this turn never returns to the run that asked for it.
          return ended
        },
      },
      { signal: host.signal },
    )
    h.config.gates.push(NOTICE_GATE)
    h.config.planGateSeconds = 0
    h.config.gateCorrections = 1
    const synthetic = h.api.synthetic.bind(h.api)
    h.api.synthetic = async (input: Record<string, unknown>): Promise<unknown> => {
      // What the plan branch holds when a run's readiness proof starts.
      if (String(input.description).includes(PREFLIGHT_MILESTONE)) {
        proved.push(...(await planBranchSubjects(h)).slice(0, 1))
      }
      return synthetic(input)
    }
    const first = h.run().catch(noop)
    try {
      await within(judging.promise, "the correction's reviewer", FACTORY_TEST_TIMEOUT_MS)
      expect((await planBranchSubjects(h))[0]).toBe(CORRECTION_SUBJECT)
      // What a dead process leaves: its lock, naming a pid that no longer runs.
      await writeFile(runLockPath(h.root, PLAN_SLUG), `${JSON.stringify({ pid: DEAD_PID })}\n`)
      proved.length = 0
      expect(await h.run()).toStartWith("failed: final plan gates did not pass")
      expect(proved).toHaveLength(1)
      expect(proved).not.toContain(CORRECTION_SUBJECT)
      expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
    } finally {
      host.abort()
      await first
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "after a landing sweep's correction reviewer left an edit the host cannot undo, no later landing is committed on the plan checkout, and the next run removes the edit and goes on",
  async () => {
    let reviews = 0
    const h: Harness = await harness(
      "unrestored-sweep-review",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: () => addNotice(h),
        integration: async () => {
          reviews += 1
          if (reviews > 1) {
            return rejectCorrection()
          }
          await leaveStrayFile(planCheckout(h))
          return verdictReply("ACCEPT")
        },
      },
      { secondTask: true },
    )
    h.config.gates.push({ ...NOTICE_GATE, afterLanding: true })
    h.config.gateCorrections = 1
    // The second task's setup reads the plan branch through the landing chain, which refuses it.
    await expect(runUnrestorable(h)).rejects.toThrow(
      "task add-negate-function setup: worktree: the correction did not complete: Read-only correction reviewer changed the plan checkout; its review is invalid; the host could not return the plan checkout to the tree the gates judged",
    )
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(await everCommitted(h, PLAN_BRANCH)).not.toContain(STRAY_FILE)
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("record landing of add-negate-function"),
    )
    // The next run is admitted with the edit still there, removes it and lands the second task.
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(await planBranchSubjects(h)).toContainEqual(
      expect.stringContaining("record landing of add-negate-function"),
    )
    expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** How long the sweep's reviewer waits for the other task to reach its landing. */
const LANDING_WAIT = { attempts: 600, intervalMs: 50 }

test(
  "a landing queued behind a landing sweep whose correction a stop ended on a checkout the host cannot return is not committed there, and the next run lands it on a clean checkout",
  async () => {
    let reviews = 0
    const correcting = Promise.withResolvers<void>()
    const h: Harness = await harness(
      "unrestored-sweep-stopped",
      "true",
      {
        develop: async ({ task, prompt }) => {
          // The second task starts once the sweep after the first landing is correcting the plan tree.
          if (task !== TASK_FILE) {
            await correcting.promise
          }
          return devWork(prompt)
        },
        review: ACCEPT,
        integrationFix: () => {
          correcting.resolve()
          return addNotice(h)
        },
        integration: async () => {
          reviews += 1
          if (reviews > 1) {
            return rejectCorrection()
          }
          // The second task's landing now waits in the landing chain behind this sweep.
          const queued = await pollUntil(
            async () =>
              (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-negate-function"]?.stage ===
              "land",
            LANDING_WAIT,
          )
          if (!queued) {
            throw new Error("the second task never reached its landing")
          }
          await leaveStrayFile(planCheckout(h))
          return interruptedByKillSwitch(h.root)
        },
      },
      { independent: true },
    )
    h.config.concurrency = 2
    h.config.gates.push({ ...NOTICE_GATE, afterLanding: true })
    h.config.gateCorrections = 1
    expect(await runUnrestorable(h)).toStartWith("stopped safely")
    expect(await everCommitted(h, PLAN_BRANCH)).not.toContain(STRAY_FILE)
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("record landing of add-negate-function"),
    )
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(await planBranchSubjects(h)).toContainEqual(
      expect.stringContaining("record landing of add-negate-function"),
    )
    expect(await keptOfCorrection(h)).toEqual(NOTHING_KEPT)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
