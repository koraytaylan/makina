import { expect, test } from "bun:test"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
import {
  packetPrompt,
  planAuthorPrompt,
  planningCoordinator,
  planningReviewPrompt,
  planToolCallingNote,
} from "../src/planningPrompts.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"

/** Names a direct-host prompt may never carry: the permission name or the Code Mode wrapper. */
const NAMESPACED_TOOL_NAME = /makina_|tools\.makina\./u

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

test(`the coordinator's relay step names /${APPROVE_COMMAND_NAME} and the dashboard on both hosts`, () => {
  for (const toolCalling of ["code-mode", "direct"] as const) {
    expect(planningCoordinator("ship it", toolCalling)).toContain(
      `/${SUMMARY_COMMAND_NAME} dashboard and /${APPROVE_COMMAND_NAME} commands here`,
    )
  }
})

test("the code-mode prompts name each tool by its permission name, never a tools.makina member", () => {
  const coordinator = planningCoordinator("ship it", "code-mode")
  const packet = packetPrompt("one", "WWSS-x.md", "brief", "code-mode")
  expect(coordinator).toContain(`${MAKINA_PERMISSIONS.plan}(`)
  expect(packet).toContain(MAKINA_PERMISSIONS.verify)
  expect(coordinator).not.toContain("tools.makina.")
  expect(packet).not.toContain("tools.makina.")
})

test("the code-mode planning rules share one return-await call and one null-is-not-failure sentence", () => {
  const nullSentence =
    "A `null` or empty outer result means the tool value was not returned, not that planning or the factory failed; re-issue the same call with an explicit return and use the host activity message as the authoritative outcome. Never report a missing tool result as a factory failure."
  expect(planToolCallingNote("code-mode")).toBe(
    `Call it as \`return await ${MAKINA_PERMISSIONS.plan}(...)\` in Code Mode. ${nullSentence}`,
  )
  expect(planningCoordinator("ship it", "code-mode")).toContain(
    `Code Mode rule: call the planning tool as \`return await ${MAKINA_PERMISSIONS.plan}({...})\`. ${nullSentence}`,
  )
  expect(planToolCallingNote("direct")).toBe(
    "Call it directly with its arguments; a failed result is a planning failure.",
  )
  expect(planningCoordinator("ship it", "direct")).not.toContain("Code Mode rule")
})

test("the direct coordinator states the failed-result blocker rule exactly once", () => {
  const blockerRule = "a failed tool result is a blocker, not success or a reason for blind retries"
  const direct = planningCoordinator("ship it", "direct")
  expect(direct.split(blockerRule).length - 1).toBe(1)
  expect(planningCoordinator("ship it", "code-mode").split(blockerRule).length - 1).toBe(1)
})

test("planning tells authors and reviewers that a task-scoped check judges its own task, with no planned failure", () => {
  const author = planAuthorPrompt(PROMPT_RECORD, PROMPT_BRIEF, "", {
    toolCalling: "direct",
    gates: [],
  })
  const packet = packetPrompt("one", "WWSS-x.md", "brief", "direct")
  const review = planningReviewPrompt(PROMPT_RECORD, "direct", { plan: PROMPT_BRIEF })
  for (const prompt of [author, packet]) {
    expect(prompt).toContain("Integration scope defers a check to the finished integration")
    expect(prompt).toContain("a task-scoped check must stay green after its own task lands")
  }
  expect(review).toContain(
    "any task-scoped check the plan expects to fail after its own task lands",
  )
})

test("the plan owner is told that every readiness issue validate_plan reports is a refusal approval applies", () => {
  const author = planAuthorPrompt(PROMPT_RECORD, PROMPT_BRIEF, "", {
    toolCalling: "direct",
    gates: [],
  })
  expect(author).toContain(
    "Validate your complete plan with validate_plan and fix its structural issues and every readiness issue it reports, each a refusal approval applies, via the appropriate owner before reporting COMPLETE.",
  )
  expect(author).not.toContain("baseline-source gaps")
})
