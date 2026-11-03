import { expect, test } from "bun:test"
import { directApprovalSentence, hasApprovalCommand } from "../src/approvalWording.ts"
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { planGuide } from "../src/planGuide.ts"
import { planningCoordinator } from "../src/planningPrompts.ts"

test("the direct host's approval sentence is one literal sentence naming the target", () => {
  expect(directApprovalSentence("it")).toBe(
    "This host has no approval command, so approve it on a host that offers one",
  )
  expect(directApprovalSentence("plans/math-tools")).toBe(
    "This host has no approval command, so approve plans/math-tools on a host that offers one",
  )
})

test("only the direct host lacks the approval command", () => {
  expect(hasApprovalCommand("direct")).toBe(false)
  expect(hasApprovalCommand("code-mode")).toBe(true)
})

test("the direct host's guide and relay step compose the shared sentence literally", () => {
  expect(planGuide("direct")).toContain(
    "Inspect the planning batch. This host has no approval command, so approve it on a host that offers one. Approval validates and squash-merges the exact independently reviewed batch into configured base_branch; the invoking checkout must be clean and on that branch;",
  )
  expect(planningCoordinator("ship it", "direct")).toContain(
    "Relay the verified branch, plan summaries, review outcome here. This host has no approval command, so approve the batch on a host that offers one.",
  )
})

test("the code-mode approval wording is unchanged by the shared direct-host sentence", () => {
  expect(planGuide("code-mode")).toContain(
    `Inspect the planning batch in the /${SUMMARY_COMMAND_NAME} dashboard, then explicitly run /${APPROVE_COMMAND_NAME} <branch or number> to validate and squash-merge the exact independently reviewed batch into configured base_branch;`,
  )
  expect(planningCoordinator("ship it", "code-mode")).toContain(
    `Relay the verified branch, plan summaries, review outcome, and /${SUMMARY_COMMAND_NAME} dashboard and /${APPROVE_COMMAND_NAME} commands here.`,
  )
  expect(planGuide("code-mode")).not.toContain("on a host that offers one")
  expect(planningCoordinator("ship it", "code-mode")).not.toContain("on a host that offers one")
})
