import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { numberPlanBriefs, validatePlanningSlug } from "@makina/core/planningBriefs.ts"
import { planningFindings } from "@makina/core/planningFindings.ts"
import { listPlanningRecords, selectPlanningRecord } from "@makina/core/planningRecords.ts"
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

test(
  "branch naming, scope selection, dependencies and unsafe paths are validated before model work",
  async () => {
    const root = await fixture()
    const first = await createPlanningBranch(root, "math-tools", "main", [briefs[0]])
    const second = await createPlanningBranch(root, "math-tools", "main", [briefs[0]])
    expect(second.branch).toBe("plans/math-tools-2")
    expect(selectPlanningRecord([first, second], "math-tools-2")).toBe(second)
    expect(selectPlanningRecord([first], "1")).toBe(first)
    // Only a decimal argument selects by plan number; a slug prefix or padded word does not.
    const { slug } = first.plans[0]
    expect(() => selectPlanningRecord([first], slug.slice(0, -1))).toThrow(
      `no planning batch matches '${slug.slice(0, -1)}'; available: ${first.branch}`,
    )
    expect(() => selectPlanningRecord([first], "ab")).toThrow(
      `no planning batch matches 'ab'; available: ${first.branch}`,
    )
    expect(() => selectPlanningRecord([], "ab")).toThrow(
      "no planning batch matches 'ab'; available: none",
    )

    expect(() => selectPlanningRecord([first, second], "")).toThrow("select one")
    expect(() => validatePlanningSlug("one-two-three-four")).toThrow("one to three")
    expect(() => validatePlanningSlug("../escape")).toThrow()
    expect(() => numberPlanBriefs([], [])).toThrow()
    expect(numberPlanBriefs([briefs[0]], ["9998-prior"])[0].slug).toBe("9999-math-core")
    expect(() => numberPlanBriefs(briefs, ["9998-prior"])).toThrow("plan number 10000 exceeds 9999")
    expect(() => numberPlanBriefs([briefs[0], briefs[0]], [])).toThrow("unique")
    expect(() => numberPlanBriefs([{ ...briefs[0], dependsOn: ["missing"] }], [])).toThrow(
      "unknown",
    )
    expect(() => numberPlanBriefs([{ ...briefs[0], dependsOn: ["math-core"] }], [])).toThrow(
      "cyclic",
    )
    expect(
      numberPlanBriefs([{ ...briefs[0], dependsOn: ["0003-prior"] }], ["0003-prior"])[0].slug,
    ).toBe("0004-math-core")
  },
  TEST_TIMEOUT_MS,
)

test(
  "symbolic-link plan parents are refused without changing their targets",
  async () => {
    const root = await fixture()
    await mkdir(join(root, "docs"))
    await symlink("../.makina", join(root, "docs", "plans"))
    await gitOk(root, ["add", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "chore: unsafe fixture"])
    await expect(createPlanningBranch(root, "unsafe", "main", [briefs[0]])).rejects.toThrow(
      "unsafe planning directory",
    )
  },
  TEST_TIMEOUT_MS,
)

test("only structured medium-or-higher findings block acceptance", () => {
  expect(
    planningFindings('{"findings":[{"severity":"low","message":"cosmetic"}]}', briefs),
  ).toEqual([])
  expect(() => planningFindings("ACCEPT", briefs)).toThrow()
  expect(() => planningFindings("{}", briefs)).toThrow()
  // Non-object entries fail through the single validator with the same message as bad fields.
  for (const raw of ["null", '"text"', "7"]) {
    expect(() => planningFindings(`{"findings":[${raw}]}`, briefs)).toThrow(
      "invalid planning finding severity, plan or evidence",
    )
  }
  expect(() =>
    planningFindings('{"findings":[{"severity":"high","plan":"other","message":"bad"}]}', briefs),
  ).toThrow()
})

test.each([
  { name: "an explicit rejection", reply: { decision: "REJECT", findings: [] } },
  { name: "a lowercase rejection", reply: { summary: "rejected: no owner", findings: [] } },
  { name: "a negated acceptance", reply: { verdict: "do not ACCEPT", findings: [] } },
  {
    name: "a labeled severity",
    reply: { summary: "critical: plan omits rollback", findings: [] },
  },
  {
    name: "a blocker label",
    reply: { notes: "blocker: task 0102 has no owner", findings: [] },
  },
  {
    name: "a major label",
    reply: { notes: "Finding (major): task 0101 has no focused proof check", findings: [] },
  },
  {
    name: "off-schema blocking issues",
    reply: {
      findings: [{ severity: "low", plan: briefs[0].slug, message: "Nit." }],
      issues: [{ severity: "high", plan: briefs[0].slug, message: "Missing owner." }],
    },
  },
  { name: "a refused approval", reply: { approved: false, findings: [] } },
  { name: "a decision that does not accept", reply: { decision: "NEEDS_WORK", findings: [] } },
  { name: "a verdict that does not accept", reply: { verdict: "REVISE", findings: [] } },
  { name: "a status that does not accept", reply: { status: "changes requested", findings: [] } },
  { name: "a nested refusal", reply: { review: { accepted: false }, findings: [] } },
  // Today's reading of a field is strict: any rejection word in it withholds acceptance.
  {
    name: "a negated rejection in a field, by today's reading",
    reply: { summary: "nothing to reject", findings: [] },
  },
])("a valid review with no blocking finding but $name is not acceptance", ({ reply }) => {
  expect(() => planningFindings(JSON.stringify(reply), briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test("canonical and annotated empty reviews remain acceptance", () => {
  expect(planningFindings('{"findings":[]}', briefs)).toEqual([])
  expect(
    planningFindings('{"verdict":"ACCEPT","recordedFindings":[],"findings":[]}', briefs),
  ).toEqual([])
  expect(
    planningFindings(
      JSON.stringify({ decision: "ACCEPT", status: "ACCEPT", approved: true, findings: [] }),
      briefs,
    ),
  ).toEqual([])
  // A rejection beside a recorded blocking finding is already a non-acceptance.
  const blocking = { severity: "high" as const, plan: briefs[0].slug, message: "Missing owner." }
  expect(
    planningFindings(JSON.stringify({ decision: "REJECT", findings: [blocking] }), briefs),
  ).toEqual([blocking])
})

test.each(["bare", "fenced", "prose"])(
  "planning review %s payload preserves blocking findings and string delimiters",
  (wrapper) => {
    const findings: ReturnType<typeof planningFindings> = [
      { severity: "high", plan: briefs[0].slug, message: 'Use `theme.text` for {"status"}.' },
      { severity: "medium", plan: briefs[0].slug, message: "Test six status mappings." },
      { severity: "critical", plan: briefs[1].slug, message: "Resolve the dependency contract." },
    ]
    const payload = JSON.stringify({ findings })
    let wrapped: string
    if (wrapper === "bare") {
      wrapped = payload
    } else if (wrapper === "fenced") {
      wrapped = `\`\`\`json\n${payload}\n\`\`\``
    } else {
      wrapped = `Review complete.\n${payload}\nEnd of review.`
    }
    expect(planningFindings(wrapped, briefs)).toEqual(findings)
  },
)

test.each([
  "null",
  "[]",
  '[{"findings":[]}]',
  '{"findings":{}}',
  `${EMPTY_PLANNING_REVIEW}\n${EMPTY_PLANNING_REVIEW}`,
  `\`\`\`json\n${EMPTY_PLANNING_REVIEW}\n\`\`\`\n\`\`\`json\n${JSON.stringify({ findings: [null] })}\n\`\`\``,
  `${EMPTY_PLANNING_REVIEW}\n{"findings":`,
])("ambiguous or invalid planning review fails closed: %s", (reply) => {
  expect(() => planningFindings(reply, briefs)).toThrow("review must return a findings array")
})

test.each(["fencedReview", "proseReview"])(
  "wrapped %s rejections reach correction at both review scopes before readiness",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    api.controls.add("rejectPlanOnce")
    api.controls.add("rejectIntegrationOnce")
    await author(planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBeDefined()
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    const integrationReviews = api.prompts.filter((text) => text.includes("HIGH-LEVEL integration"))
    const initialAndCorrectedPlanReviews = 3
    expect(planReviews).toHaveLength(initialAndCorrectedPlanReviews)
    expect(integrationReviews).toHaveLength(2)
    expect(planReviews[1]).toContain("Clarify the public addition interface.")
    const corrections = api.prompts.filter(
      (text) =>
        text.includes("OWNER of docs/plans/") &&
        text.includes("Clarify the public addition interface."),
    )
    expect(corrections).toHaveLength(2)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test.each(["braceProseReview", "repairableReview", "missingFindingsField"])(
  "planner completes %s without restarting authors or spending review retries on formatting",
  async (mode) => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add(mode)
    const result = (await author(planner, [briefs[0]])) as { reviewedCommit: string }
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(await statusClean(record.directory)).toBe(true)
    const sessions = [...api.sessions.values()]
    expect(sessions.filter((session) => session.title.startsWith("Architect: 000"))).toHaveLength(1)
    expect(sessions.filter((session) => session.title.startsWith("Reviewer packet"))).toHaveLength(
      1,
    )
    const reviewers = sessions.filter((session) => session.title.startsWith("Architect review:"))
    expect(reviewers).toHaveLength(2)
    for (const reviewer of reviewers) {
      const prompts = api.sessions
        .get(reviewer.id)
        ?.messages.filter((message) => (message as { type?: string }).type === "user")
      expect(prompts).toHaveLength(Number(mode !== "braceProseReview") + 1)
    }
  },
  TEST_TIMEOUT_MS,
)
