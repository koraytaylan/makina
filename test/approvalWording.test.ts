import { expect, test } from "bun:test"
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { planGuide } from "../src/planGuide.ts"
import { planningCoordinator } from "../src/planningPrompts.ts"

test("the direct host's guide and relay step name the approval and dashboard commands it registers", () => {
  expect(planGuide("direct")).toContain(
    `Inspect the planning batch with /${SUMMARY_COMMAND_NAME}, then explicitly run /${APPROVE_COMMAND_NAME} <branch or number> to validate and squash-merge the exact independently reviewed batch into configured base_branch; the invoking checkout must be clean and on that branch;`,
  )
  expect(planningCoordinator("ship it", "direct")).toContain(
    `Relay the verified branch, plan summaries, review outcome, and /${SUMMARY_COMMAND_NAME} dashboard and /${APPROVE_COMMAND_NAME} commands here.`,
  )
})

test("the code-mode approval wording names the dashboard and the approval command", () => {
  expect(planGuide("code-mode")).toContain(
    `Inspect the planning batch in the /${SUMMARY_COMMAND_NAME} dashboard, then explicitly run /${APPROVE_COMMAND_NAME} <branch or number> to validate and squash-merge the exact independently reviewed batch into configured base_branch;`,
  )
  expect(planningCoordinator("ship it", "code-mode")).toContain(
    `Relay the verified branch, plan summaries, review outcome, and /${SUMMARY_COMMAND_NAME} dashboard and /${APPROVE_COMMAND_NAME} commands here.`,
  )
})

test("no host's approval wording sends the person to another host", () => {
  for (const toolCalling of ["direct", "code-mode"] as const) {
    expect(planGuide(toolCalling)).not.toContain("on a host that offers one")
    expect(planningCoordinator("ship it", toolCalling)).not.toContain("on a host that offers one")
  }
})
