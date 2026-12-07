import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The project file the plan-tier gate requires on the combined tree. */
const REQUIRED_FILE = "LICENSE-NOTICE"

/** The plan-tier gate no task satisfies: the combined tree must hold {@link REQUIRED_FILE}. */
const NOTICE_GATE = {
  name: "notice",
  command: `test -s ${REQUIRED_FILE} || { echo no-notice; exit 1; }`,
}

/** How a landing sweep announces itself. */
const LANDING_SWEEP_START = "Plan gates after a landing: running"

/** A sweep the fixture's plan tier cannot finish within one second. */
const SLOW_GATE = { name: "slow", command: "sleep 1.2" }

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
  "plan_gate_seconds = 0 sweeps no landing: the plan tier runs once, after the last task",
  async () => {
    const h = await harness("landing-sweep-off", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    expect(await h.run()).toStartWith("completed:")
    expect(landingSweeps(h)).toBe(0)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
