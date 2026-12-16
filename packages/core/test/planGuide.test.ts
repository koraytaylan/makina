import { expect, test } from "bun:test"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  SUMMARY_COMMAND_NAME,
} from "../src/commandText.ts"
import { planGuide } from "../src/planGuide.ts"
import { planContract } from "../src/planningPrompts.ts"

test("the plan guide names verify and validate_plan as the calling host names them", () => {
  const direct = planGuide("direct")
  expect(direct).toContain("request configured lightweight checks through verify,")
  expect(direct).toContain("Validate drafts with validate_plan and resolve every issue")
  expect(direct).not.toContain("makina_verify")
  const codeMode = planGuide("code-mode")
  expect(codeMode).toContain("request configured lightweight checks through makina_verify,")
  expect(codeMode).toContain("Validate drafts with makina_validate_plan and resolve every issue")
  expect(codeMode).not.toContain("tools.makina.")
})

test("the plan guide names the workflow commands and dashboard only on the code-mode host, and calls the core tools on the direct host", () => {
  const direct = planGuide("direct")
  expect(direct).toContain(
    "1. Call plan with action=discover and objective <objective>: this main chat becomes",
  )
  expect(direct).toContain("Call implement with <number or docs/plans/NNNN-slug> explicitly")
  expect(direct).toContain("Call implement with plan=<plan> again to resume a stopped run")
  expect(direct).toContain(
    "use the repair tool with plan=<number or docs/plans/NNNN-slug> to recover a failed or stopped run's stale baseline from the published plan (it runs no independent review); a plan refused at admission is repaired automatically, with an independent review",
  )
  expect(direct).not.toContain("[what to check]")
  expect(direct).not.toContain(`/${SUMMARY_COMMAND_NAME} dashboard`)
  expect(direct).not.toContain(`/${PLAN_COMMAND_NAME}`)
  expect(direct).not.toContain(`/${IMPLEMENT_COMMAND_NAME}`)
  expect(direct).not.toContain(`/${REPAIR_COMMAND_NAME}`)
  const codeMode = planGuide("code-mode")
  expect(codeMode).toContain(`1. Run /${PLAN_COMMAND_NAME} <objective>: this main chat becomes`)
  expect(codeMode).toContain(
    `Inspect the planning batch in the /${SUMMARY_COMMAND_NAME} dashboard, then explicitly run`,
  )
  expect(codeMode).toContain(
    `Run /${IMPLEMENT_COMMAND_NAME} <number or docs/plans/NNNN-slug> explicitly`,
  )
  expect(codeMode).toContain(`Rerun /${IMPLEMENT_COMMAND_NAME} <plan> to resume a stopped run`)
  expect(codeMode).toContain(`use /${REPAIR_COMMAND_NAME} [what to check] for independently`)
})

test("the plan guide says on each host that the host itself runs the roles", () => {
  expect(planGuide("direct")).toContain(
    "The host starts each developer, reviewer, and architect itself;",
  )
  expect(planGuide("code-mode")).toContain(
    "The host drives each task itself through developers, reviewers, and architects;",
  )
})

test(`the direct host guide names its /${SUMMARY_COMMAND_NAME} and /${APPROVE_COMMAND_NAME} commands and no OpenCode-only step`, () => {
  const direct = planGuide("direct")
  expect(direct).toContain(`/${SUMMARY_COMMAND_NAME}`)
  expect(direct).not.toContain("OpenCode")
  expect(direct).toContain(`/${APPROVE_COMMAND_NAME} <branch or number>`)
  expect(planGuide("code-mode")).toContain(`/${APPROVE_COMMAND_NAME} <branch or number>`)
})

test("both planning instructions explain when preflights receive plan setup", () => {
  for (const guidance of [planGuide("direct"), planContract("direct")]) {
    expect(guidance).toContain("matches a PLAN.md check by name and definition")
    expect(guidance).toContain("runs the plan's setup_checks")
    expect(guidance).toContain("Other preflights must work without that setup")
  }
})
