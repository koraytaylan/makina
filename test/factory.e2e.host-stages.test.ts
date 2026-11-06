/** A whole run whose host drives its stages: no coordinator session, the same budgets, recovery and stops. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import type { TaskStageEvent } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { failedReport, INVALID_REPORT, planBlockerReport } from "./developerReport.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch, shellFreeWork } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

const FIRST_TASK_FILE = "0101-add-math-functions"

const PLAN = "0001-add-math-module"
const FIRST_TASK = "add-math-functions"
const COORDINATOR_TITLE = "Task orchestrator"
const INVOKING_CHAT = "fake-parent"
const ORCHESTRATOR_MODEL = "test/orchestrator-model"
/** The stages no role works, which the stage tests here leave out; the card tests pin them. */
const SCRIPTED_STAGES: ReadonlySet<string> = new Set(["queued", "setup", "teardown"])

/** A harness run as a host that drives its stages, collecting its stage reports. */
async function hostDriven(name: string, script: Script, configText?: string) {
  const events: TaskStageEvent[] = []
  const h = await harness(name, "true", script, {
    configText,
    drivesStages: true,
    onTaskStage: (event) => events.push(event),
  })
  const stagesOf = (task: string) =>
    events
      .filter((event) => event.task === task && !SCRIPTED_STAGES.has(event.stage))
      .map((event) => event.stage)
  const taskState = async () => (await loadCheckpoint(h.root, PLAN))?.tasks[FIRST_TASK]
  const milestones = () => h.api.activity.map((entry) => String(entry.description))
  return { h, events, stagesOf, taskState, milestones }
}

test(
  "a run whose host drives its stages lands every task with no coordinator session",
  async () => {
    const run = await hostDriven("host-stages", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    const { h } = run
    expect(await h.run()).toStartWith("completed:")
    const titles = h.api.created.map((entry) => String(entry.title))
    expect(titles.filter((title) => title.startsWith(COORDINATOR_TITLE))).toEqual([])
    expect(titles.some((title) => title.startsWith("Developer: 0101"))).toBe(true)
    expect(h.api.created.every((entry) => entry.parentID === INVOKING_CHAT)).toBe(true)
    expect(h.api.prompts.filter((text) => text.includes("orchestrator instructions"))).toEqual([])
    expect(run.stagesOf(FIRST_TASK)).toEqual(["develop", "gate", "review", "land", "done"])
    expect(run.events.find((event) => event.stage === "develop")).toEqual({
      plan: PLAN,
      task: FIRST_TASK,
      stage: "develop",
      model: expect.any(String),
      at: expect.any(Number),
    })
    expect((await run.taskState())?.orchestratorSessionID).toBeUndefined()
    const milestones = run.milestones()
    expect(milestones).toContain(`Task ${FIRST_TASK}: review.`)
    expect(milestones.filter((text) => text.startsWith(`Task ${FIRST_TASK} done: `))).toHaveLength(
      1,
    )
    const [models] = milestones.filter((text) => text.startsWith("Models: "))
    expect(models).toStartWith("Models: developer ")
    expect(models).not.toContain("orchestrator")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run with no coordinator never resolves or looks up its configured orchestrator model",
  async () => {
    const lookups: string[] = []
    const h = await harness(
      "host-stages-models",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        configText: MODELS_ALL,
        drivesStages: true,
        modelExists: (model) => {
          lookups.push(model)
          return Promise.resolve(model !== ORCHESTRATOR_MODEL)
        },
      },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(lookups).not.toContain(ORCHESTRATOR_MODEL)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run whose host does not drive its stages keeps its coordinator and reports no stage",
  async () => {
    const events: TaskStageEvent[] = []
    const h = await harness(
      "coordinator-stages",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { onTaskStage: (event) => events.push(event) },
    )
    expect(await h.run()).toStartWith("completed:")
    const titles = h.api.created.map((entry) => String(entry.title))
    expect(titles.some((title) => title.startsWith(COORDINATOR_TITLE))).toBe(true)
    expect(events).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop during a host-driven stage keeps its stage and budgets, and the run resumes",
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
      integration: ACCEPT,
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
      integration: ACCEPT,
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
  "a fresh developer retry receives the failure history and no orchestrator direction",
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
      integration: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    const retry = run.h.api.prompts.find((text) => text.includes("# Failed implementation history"))
    expect(retry).toContain("did not return a valid report")
    expect(retry).not.toContain("rchestrator instructions")
    expect((await run.taskState())?.developerFailureCount).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a developer's FAILED report reaches the architect with no developer retry",
  async () => {
    let developers = 0
    const run = await hostDriven("host-stages-escalation", {
      develop: ({ task, prompt }) => {
        if (task !== FIRST_TASK_FILE) {
          return devWork(prompt)
        }
        developers += 1
        return failedReport("API rejects nulls", ["Used the API"], ["proof: exit 1"])
      },
      takeover: ({ prompt }) => {
        expect(prompt).toContain("API rejects nulls")
        return shellFreeWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    expect(developers).toBe(1)
    const state = await run.taskState()
    expect(state?.architectTakenOver).toBe(true)
    expect(state?.developerFailureCount).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan amendment and a task's failure report name no orchestrator direction with no coordinator",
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
    expect(outcome).not.toContain("Orchestrator instructions")
    expect(amendments[0]).toContain("# Failed implementation history")
    expect(amendments[0]).not.toContain("Orchestrator instructions")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed host-driven task reports its stage once and publishes one failure milestone",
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
  "an escalated plan blocker still reaches its architect with no coordinator",
  async () => {
    const run = await hostDriven("host-stages-blocker", {
      develop: () => planBlockerReport("Criteria contradict", ["Read the plan"], ["gate A vs B"]),
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await run.h.run()).toStartWith("completed:")
    expect(run.stagesOf(FIRST_TASK).slice(0, 2)).toEqual(["develop", "architect"])
    expect((await run.taskState())?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stage listener that throws is logged and never changes the task",
  async () => {
    const h = await harness(
      "host-stages-listener",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        drivesStages: true,
        onTaskStage: () => {
          throw new Error("board unavailable")
        },
      },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.logs.some((line) =>
        line.endsWith(`task ${FIRST_TASK}: the develop stage report failed: board unavailable`),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
