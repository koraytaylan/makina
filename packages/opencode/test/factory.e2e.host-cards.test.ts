/** What a stage-driving host's cards are fed: scripted setup and teardown, and each stage's note and model. */
import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import type { TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { GATE_CORRECTION_LEAD } from "@makina/core/prompts.ts"
import {
  completeReport,
  INVALID_REPORT,
  planBlockerReport,
} from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { conflictingReadmeHarness } from "./factoryE2eConflictHelpers.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  crashOnLandingSave,
  DEVELOP,
  devWork,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const PLAN = "0001-add-math-module"
const FIRST_TASK = "add-math-functions"
const ACCEPTING: Script = { develop: DEVELOP, review: ACCEPT }
const SETUP_STEPS = [
  "ownership",
  "checkpoint",
  "worktree",
  "baseline",
  "dependencies",
  "claim",
  "contract",
  "instructions",
]

/** The stage reports of a run: every event, one task's, and its `stage (note)` lines. */
function stageLog() {
  const events: TaskStageEvent[] = []
  const listener = { onTaskStage: events.push.bind(events) }
  const of = (task: string) => events.filter((event) => event.task === task)
  const noted = (task: string) =>
    of(task).flatMap((event) => {
      if (event.note === undefined) {
        return []
      }
      return [`${event.stage}: ${event.note}`]
    })
  return { events, listener, of, noted }
}

test(
  "a task reports queued, each setup step, its stages, teardown and its outcome, in order",
  async () => {
    const log = stageLog()
    const h = await harness("cards-order", "true", ACCEPTING, log.listener)
    expect(await h.run()).toStartWith("completed:")
    // Gate commands add their own notes under the gate stage; they are asserted separately below.
    const gateNotes = log
      .of(FIRST_TASK)
      .filter((event) => event.stage === "gate" && event.note !== undefined)
      .map((event) => event.note)
    expect(gateNotes).toEqual(
      expect.arrayContaining(["unit: git diff --check", "whitespace: git diff --check"]),
    )
    const entries = log
      .of(FIRST_TASK)
      .filter((event) => !(event.stage === "gate" && event.note !== undefined))
      .map((event) => [event.stage, event.note])
    expect(entries).toEqual([
      ["queued", undefined],
      ...SETUP_STEPS.map((step) => ["setup", step]),
      ["develop", undefined],
      ["gate", undefined],
      ["review", "round 1"],
      ["land", undefined],
      ["teardown", undefined],
      ["done", undefined],
    ])
    const models = log.of(FIRST_TASK).filter((event) => event.model !== undefined)
    expect(models.map((event) => event.stage)).toEqual(["develop", "review"])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a retry, a gate correction and a review round say so in their notes",
  async () => {
    const log = stageLog()
    let developers = 0
    let correctionCheckout = ""
    let reviews = 0
    const h = await harness(
      "cards-notes",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ prompt }) => {
          developers += 1
          if (developers === 1) {
            return INVALID_REPORT
          }
          if (prompt.includes(GATE_CORRECTION_LEAD)) {
            await writeFile(join(correctionCheckout, ".gate-magic"), "ok")
            return completeReport("Added the gate marker the failed check required.")
          }
          correctionCheckout = checkoutOf(prompt)
          return devWork(prompt)
        },
        review: () => {
          reviews += 1
          if (reviews === 1) {
            return "No verdict in this reply."
          }
          if (reviews === 2) {
            return verdictReply("REJECT", [{ title: "Handle nulls", severity: "major" }])
          }
          return verdictReply("ACCEPT")
        },
      },
      log.listener,
    )
    expect(await h.run()).toStartWith("completed:")
    const notes = log.noted(FIRST_TASK).filter((line) => !line.startsWith("setup"))
    expect(notes[0]).toBe("develop: retry 1/3")
    expect(notes).toContain("develop: gate correction 1/3")
    expect(notes).toContain("review: round 1")
    expect(notes).toContain("review: round 1 · fmt")
    expect(notes).toContain("review: round 2")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect's takeover and its plan amendment are reported, on the architect's model",
  async () => {
    const log = stageLog()
    const blocked = () => planBlockerReport("Contradiction", ["Read the plan"], ["gate A vs B"])
    const h = await harness(
      "cards-amend",
      "true",
      { develop: blocked, takeover: blocked, diagnose: blocked, amendment: blocked },
      log.listener,
    )
    expect(await h.run()).toStartWith("failed:")
    const stagesNamed = (stage: string) =>
      log.of(FIRST_TASK).filter((event) => event.stage === stage)
    const architect = stagesNamed("architect").at(-1)
    expect(architect?.note).toBe("takeover")
    expect(stagesNamed("amend").map((event) => event.model)).toEqual([architect?.model])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a conflict replay says replay on its stages, and the landing after it does not",
  async () => {
    const log = stageLog()
    const h = await conflictingReadmeHarness(
      "cards-replay",
      async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "mathmod and mathops\n")
        return "Resolved."
      },
      undefined,
      log.listener,
    )
    expect(await h.run()).toStartWith("completed:")
    const replayed = log.events.filter((event) => event.note?.includes("replay"))
    expect(replayed.map((event) => event.stage)).toEqual(
      expect.arrayContaining(["develop", "gate", "review"]),
    )
    expect(replayed.some((event) => event.stage === "land")).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a resume reports its queued tasks afresh and finishes a landing it adopts",
  async () => {
    const log = stageLog()
    const h = await harness("cards-adopted", "true", ACCEPTING, {
      ...log.listener,
      secondTask: true,
    })
    const crash = crashOnLandingSave(FIRST_TASK)
    try {
      await h.run().catch((error: unknown) => String(error))
    } finally {
      crash.save.mockRestore()
    }
    expect(crash.crashed()).toBe(true)
    log.events.length = 0
    expect(await h.run()).toStartWith(`completed: plan ${PLAN}`)
    expect(log.of(FIRST_TASK).map((event) => event.stage)).toEqual(["teardown", "done"])
    expect(log.events.filter((event) => event.stage === "queued").length).toBeGreaterThan(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Puts a stray checkout at the first task's worktree path, which its setup's worktree step refuses. */
async function blockTaskWorktree(root: string): Promise<string> {
  await writeFile(join(root, ".gitignore"), ".makina/factory/\n")
  await sh(root, "git add .gitignore && git commit -qm 'chore: ignore factory state'")
  const stray = join(root, ".makina", "factory", PLAN, "wt", FIRST_TASK)
  await sh(root, `git worktree add -q -b stray '${stray}'`)
  return stray
}

test(
  "a failed setup step is named on the task's report and in the run's failure, its cause kept",
  async () => {
    const log = stageLog()
    const h = await harness("cards-setup", "true", ACCEPTING, log.listener)
    const stray = await blockTaskWorktree(h.root)
    const failure = await h.run().catch((error: unknown) => error)
    expect(String(failure)).toContain(
      `refused: task ${FIRST_TASK} setup: worktree: task ${FIRST_TASK} checkout ${stray} is on branch stray`,
    )
    const last = log.of(FIRST_TASK).at(-1)
    expect(last?.stage).toBe("failed")
    expect(last?.note).toStartWith(`setup: worktree: task ${FIRST_TASK} checkout`)
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a setup step that fails under a run stop reads stopped, and the run records the stop",
  async () => {
    const log = stageLog()
    const stop = new AbortController()
    const h = await harness("cards-setup-stop", "true", ACCEPTING, {
      ...log.listener,
      signal: stop.signal,
      onTaskStage: (event) => {
        log.listener.onTaskStage(event)
        if (event.task === FIRST_TASK && event.note === "worktree") {
          stop.abort(new Error("stop requested"))
        }
      },
    })
    await blockTaskWorktree(h.root)
    expect(await h.run()).toContain("concurrent failure")
    const last = log.of(FIRST_TASK).at(-1)
    expect(last?.stage).toBe("stopped")
    expect(last?.note).toStartWith(`setup: worktree: task ${FIRST_TASK} checkout`)
    expect(log.of(FIRST_TASK).some((event) => event.stage === "failed")).toBe(false)
    expect((await loadCheckpoint(h.root, PLAN))?.phase).toBe("stopped")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed teardown step is named in a report and never changes the landed task",
  async () => {
    const log = stageLog()
    const h = await harness("cards-teardown", "true", ACCEPTING, log.listener)
    const gitModule = await import("@makina/core/git.ts")
    const original = gitModule.gitOk
    let refused = 0
    const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
      const [command, action] = args
      if (cwd === h.root && command === "branch" && action === "-D" && refused === 0) {
        refused += 1
        return Promise.reject(new Error("simulated branch deletion failure"))
      }
      return original(cwd, args, options)
    })
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      stub.mockRestore()
    }
    expect(refused).toBe(1)
    const landed = log.events.filter((event) => event.note === "branch deletion failed")
    expect(landed.map((event) => event.stage)).toEqual(["teardown"])
    expect(log.of(landed[0].task).at(-1)?.stage).toBe("done")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
