import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { gitOk } from "@makina/core/git.ts"
import { planAuthorizationPath } from "@makina/core/planPaths.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  failingPlanTier,
  NOTICE_GATE,
  planBranchSubjects,
  planCheckout,
  REQUIRED_FILE,
  spentCorrections,
} from "./factoryE2eCorrectionHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import type { Harness } from "./factoryE2eHarness.ts"
import { verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** Runs of the gate in a corrected run: the failure, its confirmation and the pass. */
const NOTICE_GATE_RUNS = 3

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
  "a correction that leaves host configuration beside its real change is refused unreviewed, committed nowhere and discarded",
  async () => {
    let reviews = 0
    const h: Harness = await failingPlanTier("plan-gate-host-configuration", {
      integrationFix: async () => {
        await writeFile(join(planCheckout(h), REQUIRED_FILE), "notice\n")
        await mkdir(join(planCheckout(h), "tools"), { recursive: true })
        await writeFile(join(planCheckout(h), "tools", ".mcp.json"), "{}\n")
        return "Added the notice and a server for it."
      },
      integration: () => {
        reviews += 1
        return verdictReply("ACCEPT")
      },
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain(
      "the architect changed host configuration: tools/.mcp.json is host configuration, which OpenCode or Claude Code loads settings, programs or code from, so no factory role changes it and the host takes in no change of it; a person makes that change; a correction may only change project files",
    )
    expect(reviews).toBe(0)
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("correct the plan tree"),
    )
    expect(
      (await gitOk(planCheckout(h), ["status", "--porcelain", "--untracked-files=all"])).trim(),
    ).toBe("")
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
  "a stop during a correction stops the run, leaves no correction edit in the plan checkout and spends no correction",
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
    expect(await spentCorrections(h)).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
