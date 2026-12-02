import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { gitOk } from "@makina/core/git.ts"
import { planAuthorizationPath } from "@makina/core/planPaths.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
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

/** Runs of the gate in a corrected run: the failure, its confirmation and the pass. */
const NOTICE_GATE_RUNS = 3

/** The plan checkout of the fixture run. */
function planCheckout(h: Harness): string {
  return integrationWorktreePath(h.root, PLAN_SLUG)
}

/** A run whose tasks land and whose plan tier then fails on `NOTICE_GATE`. */
async function failingPlanTier(name: string, script: Script): Promise<Harness> {
  const h = await harness(name, "true", { develop: DEVELOP, review: ACCEPT, ...script })
  h.config.gates.push(NOTICE_GATE)
  // Only the final sweep judges the plan tree in these runs.
  h.config.planGateSeconds = 0
  return h
}

/** The subjects of the plan branch's commits, newest first. */
async function planBranchSubjects(h: Harness): Promise<string[]> {
  const log = await gitOk(h.root, ["log", "--format=%s", `plan/${PLAN_SLUG}`])
  return log.trim().split("\n")
}

test(
  "a failed final plan gate is corrected in the run: the architect's reviewed correction is committed and the plan lands",
  async () => {
    const prompts: string[] = []
    const h: Harness = await failingPlanTier("plan-gate-corrected", {
      integrationFix: async ({ prompt }) => {
        prompts.push(prompt)
        await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
        return "Added the notice the gate requires."
      },
      integration: ({ prompt }) => {
        prompts.push(prompt)
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    const [architect, reviewer] = prompts
    expect(architect).toContain("no-notice")
    expect(architect).toContain(NOTICE_GATE.command)
    // The reviewer judges exactly the correction's diff.
    expect(reviewer).toContain(`+++ b/${REQUIRED_FILE}`)
    expect(await readFile(join(h.root, REQUIRED_FILE), "utf8")).toBe("notice\n")
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.phase).toBe("landed")
    // A correction the next sweep proves is not charged to the run's budget.
    expect(saved?.planGateCorrections).toBe(0)
    // The gate failed, failed again when confirmed, and passed on the corrected tree.
    expect(h.logs.filter((line) => line.includes("gate 'notice': started"))).toHaveLength(
      NOTICE_GATE_RUNS,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a correction independent review rejects is discarded, its rejection reaches the next architect, and a spent budget fails the plan",
  async () => {
    const architects: string[] = []
    const h: Harness = await failingPlanTier("plan-gate-rejected", {
      integrationFix: async ({ prompt }) => {
        architects.push(prompt)
        await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
        return "Added the notice."
      },
      integration: () =>
        verdictReply("REJECT", [{ title: "The notice names no licence", severity: "major" }]),
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("The host's in-run correction did not stand")
    expect(report).toContain("The notice names no licence")
    expect(architects).toHaveLength(h.config.gateCorrections)
    expect(architects[0]).not.toContain("An earlier correction was rejected")
    expect(architects[1]).toContain("The notice names no licence")
    // Nothing a rejected correction wrote stays on the plan branch or in its checkout.
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("correct the plan tree"),
    )
    expect((await gitOk(planCheckout(h), ["status", "--porcelain"])).trim()).toBe("")
    const saved = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(saved?.phase).toBe("failed")
    expect(saved?.planGateCorrections).toBe(h.config.gateCorrections)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a correction that edits the plan record is refused unreviewed and discarded",
  async () => {
    let reviews = 0
    const h: Harness = await failingPlanTier("plan-gate-record-edit", {
      integrationFix: async () => {
        await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
        await writeFile(planAuthorizationPath(planCheckout(h), h.plan.relPath), "waived\n")
        return "Added the notice and recorded a waiver."
      },
      integration: () => {
        reviews += 1
        return verdictReply("ACCEPT")
      },
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("the architect changed protected plan records")
    expect(reviews).toBe(0)
    expect((await gitOk(planCheckout(h), ["status", "--porcelain"])).trim()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a correction architect that changes nothing spends the budget and the plan fails with its report",
  async () => {
    const h = await failingPlanTier("plan-gate-unchanged", {
      integrationFix: () => "The gate cannot pass without changing the approved records.",
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain(
      "the architect changed nothing: The gate cannot pass without changing the approved records.",
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate that only timed out is never handed to a correction",
  async () => {
    let architects = 0
    const h = await harness("plan-gate-timeout-uncorrected", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integrationFix: () => {
        architects += 1
        return "Nothing to do."
      },
    })
    h.config.gates.push({ name: "slow", command: "sleep 5", timeoutMs: 50 })
    h.config.planGateSeconds = 0
    expect(await h.run()).toStartWith("failed: final plan gates did not pass")
    expect(architects).toBe(0)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planGateCorrections).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop during a correction stops the run and leaves no correction edit in the plan checkout",
  async () => {
    const h: Harness = await failingPlanTier("plan-gate-stop", {
      integrationFix: async () => {
        await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
        await requestStop(h.root, PLAN_SLUG, "dashboard")
        return "Added the notice."
      },
      integration: () => verdictReply("ACCEPT"),
    })
    expect(await h.run()).toStartWith("stopped")
    expect((await gitOk(planCheckout(h), ["status", "--porcelain"])).trim()).toBe("")
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("correct the plan tree"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)
