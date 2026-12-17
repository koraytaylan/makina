import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { finalSweepChecks } from "@makina/core/planChecks.ts"
import { sh } from "@makina/core/test/execution.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks, roots } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The plan's own `checks` line in the fixture's PLAN.md frontmatter. */
const PLAN_CHECKS_LINE = /^checks: .*\n/mu

/** A deadline a sleeping gate cannot meet. */
const SHORT_TIMEOUT_MS = 50

/** How a landing sweep announces itself. */
const LANDING_SWEEP_START = "Plan gates after a landing: running"

/** How many landing sweeps the run announced. */
function landingSweeps(h: Harness): number {
  return h.api.activity.filter((entry) => JSON.stringify(entry).includes(LANDING_SWEEP_START))
    .length
}

/** The log lines of the final plan gates, from their start. */
function finalSweep(logs: readonly string[]): string[] {
  return logs.slice(logs.findIndex((line) => line.includes("starting the final plan gates")))
}

/** How often the sweep started `gate`'s command. */
function runs(logs: readonly string[], gate: string): number {
  return finalSweep(logs).filter((line) => line.includes(`gate '${gate}': started`)).length
}

/** A gate that fails until `marker`, a file outside the checkout, exists, and creates it on failing. */
function failsOnce(root: string): string {
  const marker = `${root}.flaked`
  roots.push(marker)
  return `test -f '${marker}' || { : > '${marker}'; echo measured-over-budget; exit 1; }`
}

test(
  "a final plan gate that fails once and passes when run again lands the plan and is named as not deterministic",
  async () => {
    const h = await harness("final-gate-unstable", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    h.config.gates.push({ name: "budget", command: failsOnce(h.root) })
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(runs(h.logs, "budget")).toBe(2)
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        "gate 'budget': passed when run again on the same tree; its proof is not deterministic",
      ),
    )
    expect(JSON.stringify(h.api.activity)).toContain(
      "Not deterministic (failed once, passed when run again on the same tree): budget.",
    )
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate that fails again when run a second time fails the plan and says the failure repeated",
  async () => {
    const h = await harness("final-gate-repeats", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    h.config.gates.push({ name: "budget", command: "echo measured-over-budget; exit 1" })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("final plan gate budget failed")
    expect(report).toContain("measured-over-budget")
    expect(report).toContain(
      "The host ran this gate a second time on the same tree and it failed again.",
    )
    expect(runs(h.logs, "budget")).toBe(2)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed final plan gate that ran longer than gate_confirm_seconds is not run again, and says so",
  async () => {
    const h = await harness("final-gate-long", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    h.config.gateConfirmSeconds = 1
    h.config.gates.push({ name: "budget", command: "sleep 1.2; echo measured-over-budget; exit 1" })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("The host did not run this gate a second time")
    expect(runs(h.logs, "budget")).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a terminated confirmation reports both attempts and spends no plan correction",
  async () => {
    let architects = 0
    const h = await harness("final-gate-inconclusive", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integrationFix: () => {
        architects += 1
        return "Nothing to do."
      },
    })
    h.config.planGateSeconds = 0
    h.config.gates.push({ name: "budget", command: `${failsOnce(h.root)}; kill -TERM $$` })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("\nmeasured-over-budget\n")
    expect(report).toContain("gate process killed by SIGTERM")
    expect(report).toContain("inconclusive")
    expect(report).not.toContain("failed again")
    expect(runs(h.logs, "budget")).toBe(2)
    expect(architects).toBe(0)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planGateCorrections).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate that timed out is not run again and is never handed to a correction",
  async () => {
    let architects = 0
    const h = await harness("final-gate-timeout", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integrationFix: () => {
        architects += 1
        return "Nothing to do."
      },
    })
    h.config.planGateSeconds = 0
    h.config.gates.push({ name: "slow", command: "sleep 5", timeoutMs: SHORT_TIMEOUT_MS })
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(runs(h.logs, "slow")).toBe(1)
    expect(architects).toBe(0)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planGateCorrections).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "plan_gate_seconds = 0 sweeps no landing, and the final sweep after the last task runs only the plan tier: no task's own checks or task-scoped gates run again after the task landed",
  async () => {
    const h = await harness("final-gate-plan-tier-only", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    h.config.planGateSeconds = 0
    const { gates } = finalSweepChecks(h.plan, h.config)
    expect(gates.map((gate) => gate.name)).toEqual(["integration-whitespace"])
    h.config.requireUnattendedIntegrationGate = true
    expect(await h.run(true)).toContain("final plan gates passed")
    expect(JSON.stringify(h.api.activity)).toContain("Verification scope: task and combined-tree")
    expect(runs(h.logs, "integration-whitespace")).toBe(1)
    // The task tier passed in each task's own sweep before it landed.
    expect(h.logs.some((line) => line.includes("gate 'unit': started"))).toBe(true)
    for (const name of ["unit", "whitespace"]) {
      expect(runs(h.logs, name)).toBe(0)
    }
    expect(finalSweep(h.logs).join("\n")).not.toContain("/whitespace")
    expect(landingSweeps(h)).toBe(0)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

async function withoutPlanChecks() {
  const h = await harness("final-gate-empty-tier", "true", { develop: DEVELOP, review: ACCEPT })
  h.config.planGateSeconds = 0
  // With no plan check to execute, the integration witness cites a pinned source instead.
  const planFile = join(h.root, h.plan.relPath, "PLAN.md")
  const text = await readFile(planFile, "utf8")
  await writeFile(
    planFile,
    text
      .replace(PLAN_CHECKS_LINE, "")
      .replace(
        'role: architect, command: "git diff --check"}',
        'role: architect, command: "git diff --check", constraints: [{task: "$integration", name: readme, sources: [README.md], checks: [{name: readme-proof, command: "git diff --check"}]}]}',
      ),
  )
  await sh(h.root, "git commit -qam 'chore: drop the plan check'")
  // The run reads this plan object, so it takes the committed record in place.
  Object.assign(h.plan, {
    checks: undefined,
    ...(await loadPlan(dirname(planFile))),
    relPath: h.plan.relPath,
  })
  return h
}

test(
  "no-op integration commands never claim a combined-tree proof",
  async () => {
    const h = await withoutPlanChecks()
    h.config.landStrategy = "squash"
    h.config.gates.push({ name: "placeholder", command: "exit 0" })
    const report = await h.run()
    const evidence = "only no-op integration commands ran (no combined-tree proof)"
    expect(report).toStartWith("completed:")
    expect(report).toContain(evidence)
    expect(JSON.stringify(h.api.activity)).toContain(
      "Verification scope: task-only (integration commands are no-ops)",
    )
    expect(await readFile(join(h.root, h.plan.relPath, "STATUS.md"), "utf8")).toContain(evidence)
    expect((await sh(h.root, "git log -1 --format=%B")).output).toContain(evidence)
    expect(runs(h.logs, "placeholder")).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan with no plan-tier gate lands after its tasks without a final sweep, and says so",
  async () => {
    const h = await withoutPlanChecks()
    expect(finalSweepChecks(h.plan, h.config).gates).toEqual([])
    h.config.requireUnattendedIntegrationGate = true
    expect(await h.run(true)).toContain("unattended implementation requires a combined-tree gate")
    h.config.gates.push({ name: "placeholder", command: "exit 0" })
    expect(await h.run(true)).toContain("unattended implementation requires a combined-tree gate")
    h.config.gates.pop()
    expect(await loadCheckpoint(h.root, PLAN_SLUG)).toBeUndefined()
    const report = await h.run()
    expect(report).toStartWith("completed:")
    expect(report).toContain("task-only verification (no combined-tree gate ran)")
    expect(JSON.stringify(h.api.activity)).toContain("Verification scope: task-only")
    expect(finalSweep(h.logs).filter((line) => line.includes("': started"))).toEqual([])
    expect(h.logs).toContainEqual(
      expect.stringContaining("final plan gates: no plan-tier gate is declared; landing the plan."),
    )
    expect(JSON.stringify(h.api.activity)).toContain("the plan declares no repo-wide gate")
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "plan-tier gates that repeat one command run once in the final sweep, and a failure names the check it stood for",
  async () => {
    const h = await harness("final-gate-stands-for", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    const command = "echo measured-over-budget; exit 1"
    h.config.gates.push({ name: "late", command }, { name: "budget", command })
    expect(finalSweepChecks(h.plan, h.config).repeats).toEqual([
      { name: "budget", standsIn: "late" },
    ])
    const report = await h.run()
    expect(report).toContain("final plan gate late (also the check budget) failed")
    expect(finalSweep(h.logs).join("\n")).toContain("budget (late)")
    expect(runs(h.logs, "budget")).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
