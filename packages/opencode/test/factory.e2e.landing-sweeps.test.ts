import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  integrationWorktreePath,
  loadCheckpoint,
  taskWorktreePath,
} from "@makina/core/checkpoint.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { settled, within } from "@makina/core/test/timing.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  checkpointModule,
  FACTORY_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The project file the plan-tier gate requires on the combined tree. */
const REQUIRED_FILE = "LICENSE-NOTICE"

/** The plan-tier gate no task satisfies: the combined tree must hold {@link REQUIRED_FILE}. */
const NOTICE_GATE = {
  afterLanding: true as const,
  name: "notice",
  command: `test -s ${REQUIRED_FILE} || { echo no-notice; exit 1; }`,
}

test(
  "a gate that needs a later task runs only at final acceptance and spends no early correction",
  async () => {
    let corrections = 0
    const h = await harness(
      "later-task",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: () => {
          corrections += 1
          return "The second task creates this file."
        },
      },
      { secondTask: true },
    )
    h.config.gates.push({ name: "combined", command: "test -s src/mathops.ts" })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(corrections).toBe(0)
    expect(landingSweeps(h)).toBe(0)
    expect(h.logs.filter((line) => line.includes("gate 'combined': started"))).toHaveLength(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** How a landing sweep announces itself. */
const LANDING_SWEEP_START = "Plan gates after a landing: running"

/** A sweep the fixture's plan tier cannot finish within one second. */
const SLOW_GATE = { afterLanding: true as const, name: "slow", command: "sleep 1.2" }

/** The task whose setup a test makes fail. */
const SECOND_TASK = "add-negate-function"

/** How long a failed run is given to settle while a landing sweep it started still runs. */
const SETTLE_WAIT_MS = 2000

/** The line of `logs` that first contains `text`, as its index. */
function logged(logs: readonly string[], text: string): number {
  return logs.findIndex((line) => line.includes(text))
}

/** How many landing sweeps the run announced. */
function landingSweeps(h: Harness): number {
  return h.api.activity.filter((entry) => JSON.stringify(entry).includes(LANDING_SWEEP_START))
    .length
}

test(
  "a landing that breaks the plan tier is corrected while the run's other tasks still run, and the final gates then pass uncorrected",
  async () => {
    let corrections = 0
    const h: Harness = await harness(
      "landing-sweep-corrects",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: async () => {
          corrections += 1
          await writeFile(
            join(integrationWorktreePath(h.root, PLAN_SLUG), REQUIRED_FILE),
            "notice\n",
          )
          return "Added the notice the gate requires."
        },
        integration: () => verdictReply("ACCEPT"),
      },
      { secondTask: true },
    )
    h.config.gates.push(NOTICE_GATE)
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(corrections).toBe(1)
    const notices = h.api.activity.map((entry) => entry.description).join("\n")
    expect(notices).toContain("intermediate sweeps up to 1 with 1 check")
    // The correction stood before the second task landed, so that task forked from a passing tree.
    const corrected = logged(h.logs, "plan gates after a landing passed")
    expect(corrected).toBeGreaterThan(-1)
    expect(corrected).toBeLessThan(logged(h.logs, "task add-negate-function: landed"))
    expect(await readFile(join(h.root, REQUIRED_FILE), "utf8")).toBe("notice\n")
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.phase).toBe("landed")
    expect(saved?.planGateCorrections).toBe(0)
    expect(saved?.planTierMs).toBeGreaterThanOrEqual(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a landing sweep applies a failed gate's approved fix and commits it on the plan branch during the run",
  async () => {
    const h = await harness(
      "landing-sweep-fix",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
    h.config.gates.push({ ...NOTICE_GATE, fix: `echo notice > ${REQUIRED_FILE}` })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    const fixed = logged(h.logs, "committed the approved fix of gate 'notice' on the plan branch")
    expect(fixed).toBeGreaterThan(-1)
    expect(fixed).toBeLessThan(logged(h.logs, "task add-negate-function: landed"))
    expect(h.api.created.map((entry) => String(entry.title))).not.toContainEqual(
      expect.stringContaining("plan gate correction"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failure a landing sweep cannot correct does not fail the run early: the other tasks land and the final gates fail the plan",
  async () => {
    const h = await harness(
      "landing-sweep-uncorrected",
      "true",
      {
        develop: DEVELOP,
        review: ACCEPT,
        integrationFix: () => "The gate cannot pass without changing the approved records.",
      },
      { secondTask: true },
    )
    h.config.gates.push(NOTICE_GATE)
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(logged(h.logs, "notice still failing; the run continues")).toBeGreaterThan(-1)
    expect(logged(h.logs, "task add-negate-function: landed")).toBeGreaterThan(-1)
    // A sweep whose failure stood ends the run's landing sweeps.
    expect(landingSweeps(h)).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan tier whose sweep takes longer than plan_gate_seconds is swept after one landing only, then once at the end",
  async () => {
    const h = await harness(
      "landing-sweep-slow",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { fanout: true },
    )
    h.config.planGateSeconds = 1
    h.config.gates.push(SLOW_GATE)
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(landingSweeps(h)).toBe(1)
    expect(logged(h.logs, "longer than the 1s a landing is swept within")).toBeGreaterThan(-1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the landing threshold includes the approved fix and the final gates keep that measurement",
  async () => {
    const h = await harness(
      "landing-sweep-slow-fix",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { fanout: true },
    )
    h.config.planGateSeconds = 1
    h.config.gates.push({
      ...NOTICE_GATE,
      fix: `${SLOW_GATE.command} && echo notice > ${REQUIRED_FILE}`,
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(landingSweeps(h)).toBe(1)
    expect(logged(h.logs, "longer than the 1s a landing is swept within")).toBeGreaterThan(-1)
    const oneSecondMs = 1000
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planTierMs).toBeGreaterThan(oneSecondMs)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run whose task worker throws does not settle while a landing sweep it started still runs",
  async () => {
    const correcting = Promise.withResolvers<void>()
    const setupFailed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h: Harness = await harness(
      "landing-sweep-outlived",
      "true",
      {
        develop: DEVELOP,
        review: async () => {
          // A file where the second task's checkout belongs: its setup refuses it, a host error.
          const blocked = taskWorktreePath(h.root, PLAN_SLUG, SECOND_TASK)
          await mkdir(dirname(blocked), { recursive: true })
          await writeFile(blocked, "not a checkout\n")
          return verdictReply("ACCEPT")
        },
        integrationFix: async () => {
          correcting.resolve()
          await release.promise
          return "The gate cannot pass without changing the approved records."
        },
      },
      {
        secondTask: true,
        onTaskStage: (event) => {
          if (event.task === SECOND_TASK && "stage" in event && event.stage === "failed") {
            setupFailed.resolve()
          }
        },
      },
    )
    h.config.gates.push(NOTICE_GATE)
    h.config.gateCorrections = 1
    const outcome = h.run().then(
      (report) => report,
      (error: unknown) => errorMessage(error),
    )
    try {
      await within(
        Promise.all([correcting.promise, setupFailed.promise]),
        "the sweep's correction and the second task's failed setup",
        FACTORY_TEST_TIMEOUT_MS,
      )
      expect(await settled(outcome, SETTLE_WAIT_MS)).toBe(false)
    } finally {
      release.resolve()
    }
    expect(await outcome).toContain(`task ${SECOND_TASK} setup: worktree`)
    // The sweep ended before the run did: its failure is logged, and the run then recorded its own.
    expect(logged(h.logs, "notice still failing; the run continues")).toBeGreaterThan(-1)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a landing sweep that throws ends the run's landing sweeps",
  async () => {
    const h = await harness(
      "landing-sweep-throws",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { fanout: true },
    )
    h.config.gates.push({ name: "invariant", command: "git diff --check", afterLanding: true })
    const realSave = checkpointModule.saveCheckpoint
    let refused = false
    // The first sweep's own save, of the duration it measured, fails once.
    const save = spyOn(checkpointModule, "saveCheckpoint").mockImplementation(
      async (root, checkpoint) => {
        if (!refused && checkpoint.planTierMs !== undefined) {
          refused = true
          throw new Error("simulated checkpoint write failure")
        }
        await realSave(root, checkpoint)
      },
    )
    try {
      expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    } finally {
      save.mockRestore()
    }
    expect(
      logged(
        h.logs,
        "plan gates after a landing did not complete: simulated checkpoint write failure",
      ),
    ).toBeGreaterThan(-1)
    expect(landingSweeps(h)).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
