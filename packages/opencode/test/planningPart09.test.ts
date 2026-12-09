import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { assertReviewEvidence } from "@makina/core/planningReviewFormat.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { EMPTY_PLANNING_REVIEW, signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const roots: string[] = []
const planners: Planning[] = []
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  assignEnv("XDG_STATE_HOME", stateHome)
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

function plannerFor(root: string): { api: PlanningApi; planner: Planning } {
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  api.planner = planner
  planners.push(planner)
  return { api, planner }
}

async function author(
  planner: Planning,
  plans = briefs,
  sessionId: string = crypto.randomUUID(),
): Promise<unknown> {
  await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

const reviewedPlans: PlanBrief[] = [
  { slug: "0001-math-core", objective: "Provide integer addition", dependsOn: [] },
]
const blockingFinding = {
  severity: "high",
  plan: "0001-math-core",
  message: "Missing owner for the addition contract.",
}
const ACCEPTING_REVIEW = JSON.stringify({ verdict: "ACCEPT", findings: [] })

test.each([
  {
    name: "an off-schema decision with issues",
    original: JSON.stringify({ decision: "REJECT", issues: [blockingFinding] }),
    corrected: JSON.stringify({ decision: "REJECT", issues: [blockingFinding], findings: [] }),
  },
  {
    name: "off-schema issues without a decision word",
    original: JSON.stringify({ outcome: "changes needed", issues: [blockingFinding] }),
    corrected: JSON.stringify({
      outcome: "changes needed",
      issues: [blockingFinding],
      findings: [],
    }),
  },
  {
    name: "a parsed review that never accepted",
    original: JSON.stringify({ summary: "Blocking issue: no owner" }),
    corrected: JSON.stringify({ summary: "Blocking issue: no owner", findings: [] }),
  },
  {
    name: "a present non-array findings value",
    original: JSON.stringify({ verdict: "ACCEPT", findings: "owner missing" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", findings: [] }),
  },
  {
    name: "prose with a severity-labeled finding",
    original: "Blocking (high): missing owner for X",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that accepts yet labels a finding",
    original: "ACCEPT overall. critical: plan omits rollback",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that accepts yet labels a major finding",
    original: "ACCEPT overall. Finding (major): task 0101 has no focused proof check",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that accepts yet labels a blocker",
    original: "ACCEPT overall. blocker: plan omits rollback",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose without an explicit acceptance",
    original: "Looks mostly fine to me.",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose that negates its acceptance",
    original: "I would not ACCEPT this plan: task 0102 has no owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose with a lowercase rejection",
    original: "ACCEPT? No - rejected because task 0102 has no owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose with a contracted negation",
    original: "We can\u2019t really ACCEPT this until task 0102 has an owner",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "words that reject beside an accepting payload",
    original: `I REJECT this plan.\n${ACCEPTING_REVIEW}`,
    corrected: ACCEPTING_REVIEW,
  },
  {
    name: "a refused approval missing its findings field",
    original: JSON.stringify({ verdict: "ACCEPT", approved: false }),
    corrected: JSON.stringify({ verdict: "ACCEPT", approved: false, findings: [] }),
  },
  {
    name: "a decision that does not accept missing its findings field",
    original: JSON.stringify({ verdict: "ACCEPT", decision: "NEEDS_WORK" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", decision: "NEEDS_WORK", findings: [] }),
  },
  {
    name: "a refused approval in a block that does not parse",
    original: 'ACCEPT overall.\n{"approved": false, "findings": [,]}',
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "a decision that does not accept in a block cut off",
    original: 'ACCEPT overall. {"decision": "NEEDS_WORK", "findings": [',
    corrected: EMPTY_PLANNING_REVIEW,
  },
])("format correction cannot discard a rejection from $name", ({ original, corrected }) => {
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "discarded a rejection",
  )
})

test.each([
  {
    name: "explicit prose acceptance",
    original: "ACCEPT — zero medium-or-higher findings.",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "prose acceptance that mentions acceptance",
    original: "No issue blocks acceptance. ACCEPT",
    corrected: EMPTY_PLANNING_REVIEW,
  },
  {
    name: "a parsed acceptance missing its findings field",
    original: JSON.stringify({ verdict: "ACCEPT", notes: "no high-severity risks" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", notes: "no high-severity risks", findings: [] }),
  },
  {
    name: "a parsed acceptance beside words that negate a rejection",
    original: `I do not reject this plan.\n${JSON.stringify({ verdict: "ACCEPT" })}`,
    corrected: ACCEPTING_REVIEW,
  },
  {
    name: "a repaired severity label",
    original: JSON.stringify({ findings: [{ ...blockingFinding, severity: "major" }] }),
    corrected: JSON.stringify({ findings: [{ ...blockingFinding, severity: "medium" }] }),
  },
  {
    name: "a repaired plan slug beside a preserved low observation",
    original: JSON.stringify({
      findings: [
        { severity: "low", plan: "anything", message: "Nit." },
        { ...blockingFinding, plan: "math-core" },
      ],
    }),
    corrected: JSON.stringify({
      findings: [{ severity: "low", plan: "anything", message: "Nit." }, blockingFinding],
    }),
  },
  {
    name: "a bare string finding given a blocking label",
    original: JSON.stringify({ findings: [blockingFinding.message] }),
    corrected: JSON.stringify({ findings: [blockingFinding] }),
  },
])("faithful format correction of $name is accepted", ({ original, corrected }) => {
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).not.toThrow()
})

test.each([
  {
    name: "a changed message",
    corrected: [{ ...blockingFinding, message: "Different evidence." }],
  },
  { name: "a dropped entry", corrected: [] },
  {
    name: "an added entry",
    corrected: [blockingFinding, { ...blockingFinding, message: "Extra." }],
  },
  { name: "a downgrade to low", corrected: [{ ...blockingFinding, severity: "low" }] },
  { name: "a changed blocking severity", corrected: [{ ...blockingFinding, severity: "medium" }] },
  { name: "an unassigned plan", corrected: [{ ...blockingFinding, plan: "0009-other" }] },
  { name: "an added field", corrected: [{ ...blockingFinding, evidence: "new claim" }] },
])("format correction with $name fails closed", ({ corrected }) => {
  const original = JSON.stringify({ findings: [{ ...blockingFinding, plan: "math-core" }] })
  expect(() =>
    assertReviewEvidence(original, JSON.stringify({ findings: corrected }), reviewedPlans),
  ).toThrow("changed existing decision or findings")
})

test("format correction cannot change an already-valid finding while repairing another", () => {
  const valid = { severity: "low", plan: "0001-math-core", message: "Nit." }
  const original = JSON.stringify({ findings: [valid, { ...blockingFinding, severity: "major" }] })
  const corrected = JSON.stringify({
    findings: [{ ...valid, message: "Edited nit." }, blockingFinding],
  })
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "changed existing decision or findings",
  )
})

test("format correction cannot change an existing decision field", () => {
  const original = JSON.stringify({
    verdict: "REJECT",
    findings: [{ ...blockingFinding, severity: "major" }],
  })
  const corrected = JSON.stringify({ verdict: "ACCEPT", findings: [blockingFinding] })
  expect(() => assertReviewEvidence(original, corrected, reviewedPlans)).toThrow(
    "changed existing decision or findings",
  )
})

test.each(["majorSeverityReview", "unnumberedPlanReview"])(
  "%s is repaired by format correction and its finding still reaches the plan author",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    api.controls.add("rejectPlanOnce")
    await author(planner, [briefs[0]])
    expect((await listPlanningRecords(root))[0].readyOid).toBeDefined()
    expect(
      api.prompts.some(
        (text) =>
          text.startsWith("Format correction only") &&
          text.includes("with a findings array and no other text, bare or in one") &&
          text.includes("invalid planning finding severity, plan or evidence"),
      ),
    ).toBe(true)
    expect(
      api.prompts.some(
        (text) =>
          text.includes("OWNER of docs/plans/") &&
          text.includes('"severity":"medium"') &&
          text.includes("Clarify the public addition interface."),
      ),
    ).toBe(true)
    expect(
      [...api.sessions.values()].filter((session) => session.title.startsWith("Architect: 000")),
    ).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)
