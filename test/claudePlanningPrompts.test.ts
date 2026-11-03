import { expect, test } from "bun:test"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import {
  packetPrompt,
  planAuthorPrompt,
  planningCoordinator,
  planningReviewPrompt,
} from "../src/planningPrompts.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"

/** Names a direct-host prompt may never carry: the permission name or the Code Mode wrapper. */
const NAMESPACED_TOOL_NAME = /makina_|tools\.makina\./u
/** The permission-namespaced name alone, which no Code Mode prompt carries either. */
const PERMISSION_NAME = /makina_/u

/** The plan brief the author and review prompts read. */
const PROMPT_BRIEF = { slug: "one", objective: "x", dependsOn: [] }

/** A planning record with the fields the prompts read; only prompt text is checked. */
const PROMPT_RECORD: PlanningRecord = {
  branch: `${PLANNING_BRANCH_PREFIX}fixture`,
  root: "/fixture",
  directory: "/fixture",
  baseBranch: "main",
  baseOid: "0",
  plans: [],
}

test("the direct host's planning prompts name the bare MCP tools the engine advertises, never a makina_ name", () => {
  const coordinator = planningCoordinator("ship it", "direct")
  const gates = [{ name: "lint", command: "cargo clippy" }]
  const author = planAuthorPrompt(PROMPT_RECORD, PROMPT_BRIEF, "", { toolCalling: "direct", gates })
  const packet = packetPrompt("one", "WWSS-x.md", "brief", "direct")
  const review = planningReviewPrompt(PROMPT_RECORD, "direct", { plan: PROMPT_BRIEF })
  for (const prompt of [coordinator, author, packet, review]) {
    expect(prompt).not.toMatch(NAMESPACED_TOOL_NAME)
  }
  expect(coordinator).toContain("plan(action")
  expect(author).toContain("plan(action")
  expect(author).toContain("validate_plan")
  // The plan owner sees the local gates it cannot read, so it can declare their programs.
  expect(author).toContain("- lint: cargo clippy")
  expect(packet).toContain("verify")
  expect(review).toContain("verify")
})

test("the coordinator's relay step names /makina-approve and the dashboard only on the code-mode host", () => {
  expect(planningCoordinator("ship it", "code-mode")).toContain(
    "/makina dashboard and /makina-approve commands here",
  )
  const direct = planningCoordinator("ship it", "direct")
  expect(direct).not.toContain("/makina-approve")
  expect(direct).not.toContain("/makina dashboard")
  expect(direct).toContain(
    "this host has no approval command, so approve the batch on a host that offers one",
  )
})

test("the code-mode prompts name the Code Mode member of each tool, never a makina_ name", () => {
  const coordinator = planningCoordinator("ship it", "code-mode")
  const packet = packetPrompt("one", "WWSS-x.md", "brief", "code-mode")
  expect(coordinator).toContain("tools.makina.plan(")
  expect(packet).toContain("tools.makina.verify")
  expect(coordinator).not.toMatch(PERMISSION_NAME)
  expect(packet).not.toMatch(PERMISSION_NAME)
})
