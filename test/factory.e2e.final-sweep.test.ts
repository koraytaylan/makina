import { expect, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { finalSweepChecks } from "../src/planChecks.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks, roots } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** A deadline a sleeping gate cannot meet. */
const SHORT_TIMEOUT_MS = 50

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
  "a final plan gate that timed out is not run again",
  async () => {
    const h = await harness("final-gate-timeout", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.gates.push({ name: "slow", command: "sleep 5", timeoutMs: SHORT_TIMEOUT_MS })
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(runs(h.logs, "slow")).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "packet checks that repeat one command run once in the final sweep, and the log names each repeat",
  async () => {
    const h = await harness("final-gate-repeats-command", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    const { gates, repeats } = finalSweepChecks(h.plan, h.config)
    // Both packets and the plan itself prove `git diff --check`: one command, three declarations.
    expect(repeats.map((repeat) => repeat.name)).toContain("add-negate-function/whitespace")
    expect(new Set(gates.map((gate) => gate.command)).size).toBe(gates.length)
    expect(await h.run()).toStartWith("completed:")
    for (const gate of gates) {
      expect(runs(h.logs, gate.name)).toBe(1)
    }
    for (const repeat of repeats) {
      expect(runs(h.logs, repeat.name)).toBe(0)
      expect(finalSweep(h.logs).join("\n")).toContain(`${repeat.name} (${repeat.standsIn})`)
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed gate that stood for another check of the same command names it in the failure",
  async () => {
    const h = await harness("final-gate-stands-for", "true", { develop: DEVELOP, review: ACCEPT })
    // Passes in every task's worktree and fails only in the plan checkout.
    const command = 'case "$PWD" in */wt/plan) exit 1 ;; esac'
    h.config.gates.push({ name: "late", scope: "task", command }, { name: "budget", command })
    const report = await h.run()
    expect(report).toContain("final plan gate late (also the check budget) failed")
    expect(runs(h.logs, "budget")).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
