import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { dashboardSummaryText, MAX_PLAN_TITLE_CHARACTERS } from "../src/claude/dashboardSummary.ts"
import type { DashboardPlan } from "../src/dashboard.ts"

/** A plan record with the given title and extra fields, every other field idle. */
function plan(slug: string, title: string, extra: Partial<DashboardPlan> = {}): DashboardPlan {
  return {
    slug,
    title,
    status: "Ready",
    progress: "0/1",
    outcome: "",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
    ...extra,
  }
}

test("a long plan title is cut inside its own line, and every plan keeps a line of its own", () => {
  const long = "T".repeat(MAX_COMMAND_TEXT_CHARS)
  const plans = [
    plan("0001-a", long),
    plan("0002-b", "short"),
    plan("0003-c", "short"),
    plan("0004-d", long),
  ]
  const lines = dashboardSummaryText(plans).split("\n")
  expect(lines).toHaveLength(plans.length + 1)
  for (const { slug } of plans) {
    expect(lines.filter((line) => line.startsWith(`${slug} (`))).toHaveLength(1)
  }
  expect(lines[1]).not.toContain("T".repeat(MAX_PLAN_TITLE_CHARACTERS + 1))
})

test("an unreadable checkpoint's error is shown translated and bounded, never as a raw refusal", () => {
  const cause = `refused: invalid factory checkpoint at /repo/.makina/factory/0001-a/state.json: ${"x".repeat(MAX_COMMAND_TEXT_CHARS)}`
  const line = dashboardSummaryText([plan("0001-a", "A", { checkpointError: cause })])
  expect(line).toContain("unreadable state: invalid factory checkpoint at /repo/")
  expect(line).not.toContain("refused:")
  expect(line.length).toBeLessThan(cause.length)
})
