import { expect, test } from "bun:test"
import {
  APPROVAL_NOT_STARTED_CLAUSE,
  APPROVE_COMMAND_TEXT,
  approvalArguments,
  reportBeforeStart,
} from "../src/approvalWording.ts"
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

test("the approval's help says a stop cancels it only before anything more lands, since a landed batch stays landed", () => {
  expect(APPROVE_COMMAND_TEXT.description).toEndWith(
    "The report arrives in this conversation when the approval settles; /makina-stop cancels it before anything more lands.",
  )
})

test("the approval's help says --start follows the target and starts the one plan it published", () => {
  expect(APPROVE_COMMAND_TEXT.description).toContain(
    "Starts no implementation unless --start follows the target, which starts the run of the one plan the approval published.",
  )
})

test("a final --start is the approval's start flag, and the target is everything before it", () => {
  expect(approvalArguments("plans/widgets --start")).toEqual({
    target: "plans/widgets",
    start: true,
  })
  expect(approvalArguments("  2   --start  ")).toEqual({ target: "2", start: true })
  expect(approvalArguments("--start")).toEqual({ target: "", start: true })
  expect(approvalArguments("legacy/9 --start")).toEqual({ target: "legacy/9", start: true })
})

test("--start is read only as the last whole word, and anything else stays the target", () => {
  expect(approvalArguments("")).toEqual({ target: "", start: false })
  expect(approvalArguments("plans/widgets")).toEqual({ target: "plans/widgets", start: false })
  expect(approvalArguments("--start plans/widgets")).toEqual({
    target: "--start plans/widgets",
    start: false,
  })
  expect(approvalArguments("plans/x--start")).toEqual({ target: "plans/x--start", start: false })
  expect(approvalArguments("plans/widgets --started")).toEqual({
    target: "plans/widgets --started",
    start: false,
  })
})

test("the report of an approval that starts its plan next ends at the landing and does not say nothing was started", () => {
  const landed =
    "Approved plans/widgets: squash-merged 1 plan(s) into main as abc123; planning branch retained"
  expect(APPROVAL_NOT_STARTED_CLAUSE).toBe("; implementation not started.")
  expect(reportBeforeStart(`${landed}${APPROVAL_NOT_STARTED_CLAUSE}`)).toBe(`${landed}.`)
})

test("a legacy approval starting a run keeps its cleanup warning and omits the no-start note", () => {
  const published =
    "approved: plan 0002-widgets published at docs/plans/0002-widgets and committed as abc123"
  const legacy = `${published}\n\nApproval only publishes and commits the plan; implementation was not started.`
  expect(reportBeforeStart(legacy)).toBe(published)
  expect(reportBeforeStart(`${legacy}\n\ncleanup warning`)).toBe(`${published}\n\ncleanup warning`)
})

test("a report without a no-start conclusion is returned as it is", () => {
  expect(reportBeforeStart("")).toBe("")
  const inside = `first${APPROVAL_NOT_STARTED_CLAUSE}\nsecond line`
  expect(reportBeforeStart(inside)).toBe(inside)
})
