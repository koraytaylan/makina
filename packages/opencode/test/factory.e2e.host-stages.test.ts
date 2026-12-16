/** A whole run under the host's stage drive: its stage reports, budgets, recovery and stops. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import type { TaskStageEvent } from "@makina/core/factoryTypes.ts"
import { gitOk } from "@makina/core/git.ts"
import {
  failedReport,
  INVALID_REPORT,
  planBlockerReport,
} from "@makina/core/test/developerReport.ts"
import { consultations } from "./factoryE2eConsultation.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

const PLAN = "0001-add-math-module"
const FIRST_TASK = "add-math-functions"
const INVOKING_CHAT = "fake-parent"
const RETIRED_MODEL = "test/orchestrator-model"
/** The stages no role works, which the stage tests here leave out; the card tests pin them. */
const SCRIPTED_STAGES: ReadonlySet<string> = new Set(["queued", "setup", "teardown"])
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
/** A plain accepting task's reports other than its gate commands' notes: `[stage, note]`, in order. */
const CARD_ORDER = [
  ["queued", undefined],
  ...SETUP_STEPS.map((step) => ["setup", step]),
  ["develop", undefined],
  ["gate", undefined],
  ["review", "round 1"],
  ["land", undefined],
  ["teardown", undefined],
  ["done", undefined],
]

/** A harness run that collects its stage reports; a `throwing` listener throws after recording each. */
async function hostDriven(name: string, script: Script, configText?: string, throwing = false) {
  const events: TaskStageEvent[] = []
  const h = await harness(name, "true", script, {
    configText,
    onTaskStage: (event) => {
      if (!("agent" in event)) {
        events.push(event)
      }
      if (throwing) {
        throw new Error("board unavailable")
      }
    },
  })
  const stagesOf = (task: string) =>
    events
      .filter((event) => event.task === task && !SCRIPTED_STAGES.has(event.stage))
      .map((event) => event.stage)
  const taskState = async () => (await loadCheckpoint(h.root, PLAN))?.tasks[FIRST_TASK]
  const milestones = () => h.api.activity.map((entry) => String(entry.description))
  return { h, events, stagesOf, taskState, milestones }
}

/** One task's reports as its card reads them: gate command notes, the rest in order, and the stages that name a model. */
function cardReports(events: readonly TaskStageEvent[], task: string) {
  const ofTask = events.filter((event) => event.task === task)
  const isGateNote = (event: TaskStageEvent) => event.stage === "gate" && event.note !== undefined
  return {
    gateNotes: ofTask.filter(isGateNote).map((event) => event.note),
    entries: ofTask.filter((event) => !isGateNote(event)).map((event) => [event.stage, event.note]),
    modelStages: ofTask.filter((event) => event.model !== undefined).map((event) => event.stage),
  }
}

test(
  "a run lands every task through the host's stages, every role parented on the invoking chat; a task reports queued, each setup step, its stages, teardown and its outcome, in order; a developer that completes its packet is never consulted; and a stage listener that throws is logged and never changes the task",
  async () => {
    const run = await hostDriven(
      "host-stages",
      {
        develop: DEVELOP,
        architect: () => {
          throw new Error("no failure, no consultation")
        },
        review: ACCEPT,
      },
      undefined,
      true,
    )
    const { h } = run
    expect(await h.run()).toStartWith("completed:")
    const titles = h.api.created.map((entry) => String(entry.title))
    expect(titles.some((title) => title.startsWith("Developer: 0101"))).toBe(true)
    expect(h.api.created.every((entry) => entry.parentID === INVOKING_CHAT)).toBe(true)
    // A gate stage reports each of its commands as a note, so consecutive gate reports are one stage.
    const stages = run.stagesOf(FIRST_TASK).filter((stage, index, all) => stage !== all[index - 1])
    expect(stages).toEqual(["develop", "gate", "review", "land", "done"])
    expect(run.events.find((event) => event.stage === "develop")).toEqual({
      root: h.root,
      plan: PLAN,
      task: FIRST_TASK,
      stage: "develop",
      model: expect.any(String),
      at: expect.any(Number),
    })
    const milestones = run.milestones()
    expect(milestones).toContain(`Task ${FIRST_TASK}: review.`)
    expect(milestones.filter((text) => text.startsWith(`Task ${FIRST_TASK} done: `))).toHaveLength(
      1,
    )
    const [models] = milestones.filter((text) => text.startsWith("Models: "))
    expect(models).toStartWith("Models: developer ")
    expect(models).not.toContain(RETIRED_MODEL)
    const cards = cardReports(run.events, FIRST_TASK)
    // The configured and packet checks name the same task proof.
    expect(cards.gateNotes).toContain("unit: git diff --check")
    expect(cards.gateNotes).not.toContain("whitespace: git diff --check")
    expect(h.logs.filter((line) => line.includes("gate 'unit': started"))).toHaveLength(1)
    expect(h.logs.join("\n")).not.toContain("gate 'whitespace': started")
    const review = h.api.prompts.find((prompt) => prompt.includes("# Host task gate evidence"))
    expect(review).toContain("gate 'unit' (git diff --check) -> exit 0")
    expect(review).toContain("Gate 'unit' also covers 'whitespace'")
    expect(cards.entries).toEqual(CARD_ORDER)
    expect(cards.modelStages).toEqual(["develop", "review"])
    expect(consultations(h)).toHaveLength(0)
    expect(
      h.logs.some((line) =>
        line.endsWith(`task ${FIRST_TASK}: the develop stage report failed: board unavailable`),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run never looks up the model of a retired [models].orchestrator key",
  async () => {
    const lookups: string[] = []
    const h = await harness(
      "host-stages-models",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      {
        configText: MODELS_ALL,
        modelExists: (model) => {
          lookups.push(model)
          return Promise.resolve(model !== RETIRED_MODEL)
        },
      },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(lookups).not.toContain(RETIRED_MODEL)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop during a stage keeps its stage and budgets, and the run resumes",
  async () => {
    let developers = 0
    const run = await hostDriven("host-stages-stop", {
      develop: ({ prompt }) => {
        developers += 1
        if (developers === 1) {
          return interruptedByKillSwitch(run.h.root)
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    const { h } = run
    expect(await h.run()).toStartWith("stopped safely:")
    const stopped = await run.taskState()
    expect(stopped?.stage).toBe("develop")
    expect(stopped?.developerFailureCount ?? 0).toBe(0)
    expect(stopped?.transientRetries).toBe(0)
    expect(stopped?.failureReason).toBeUndefined()
    expect(run.stagesOf(FIRST_TASK)).toEqual(["develop", "stopped"])
    expect(run.events.at(-1)?.note).toContain("stopped at develop")
    expect(run.milestones().filter((text) => text.includes("failed:"))).toEqual([])
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      `mark task ${FIRST_TASK} failed`,
    )
    expect(await h.run()).toStartWith("completed:")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lost role session restarts its stage in a fresh session with no retry spent",
  async () => {
    let developers = 0
    const run = await hostDriven("host-stages-recovery", {
      develop: ({ prompt }) => {
        developers += 1
        if (developers === 1) {
          throw new Error("Session.NotFoundError: developer deleted")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    const task = await run.taskState()
    expect(task?.transientRetries).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(run.h.logs.some((line) => line.includes("in a fresh session (1/"))).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a fresh developer retry receives the failure history",
  async () => {
    let developers = 0
    const run = await hostDriven("host-stages-retry", {
      develop: ({ prompt }) => {
        developers += 1
        if (developers === 1) {
          return INVALID_REPORT
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    const retry = run.h.api.prompts.find((text) => text.includes("# Failed implementation history"))
    expect(retry).toContain("did not return a valid report")
    expect((await run.taskState())?.developerFailureCount).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan amendment receives the failed implementation history of a task that fails",
  async () => {
    const blocked = () => planBlockerReport("Contract blocks it", ["Read it"], ["gate A vs B"])
    const amendments: string[] = []
    const run = await hostDriven("host-stages-amend-history", {
      develop: blocked,
      takeover: blocked,
      amendment: ({ prompt }) => {
        amendments.push(prompt)
        return blocked()
      },
    })
    const outcome = await run.h.run()
    expect(outcome).toStartWith("failed:")
    expect(amendments[0]).toContain("# Failed implementation history")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed task reports its stage once and publishes one failure milestone",
  async () => {
    const blocked = () => failedReport("Cannot be built", ["Tried"], ["proof: exit 1"])
    const run = await hostDriven(
      "host-stages-failed",
      { develop: blocked, takeover: blocked, diagnose: blocked, amendment: blocked },
      `base_branch = "main"\n\n[caps]\ndeveloper_retries = 1\n`,
    )
    expect(await run.h.run()).toStartWith("failed:")
    expect((await run.taskState())?.stage).toBe("failed")
    expect(run.stagesOf(FIRST_TASK).filter((stage) => stage === "failed")).toHaveLength(1)
    expect(run.stagesOf(FIRST_TASK).at(-1)).toBe("failed")
    expect(
      run.milestones().filter((text) => text.startsWith(`Task ${FIRST_TASK} failed: `)),
    ).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an escalated plan blocker reaches its architect",
  async () => {
    const run = await hostDriven("host-stages-blocker", {
      develop: () => planBlockerReport("Criteria contradict", ["Read the plan"], ["gate A vs B"]),
      takeover: DEVELOP,
      review: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    expect(run.stagesOf(FIRST_TASK).slice(0, 2)).toEqual(["develop", "architect"])
    expect((await run.taskState())?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
