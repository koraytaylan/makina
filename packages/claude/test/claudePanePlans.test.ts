/** The engine's plan rows, the digest and paged snapshot of them, and their wire's fail-closed parsers. */
import { expect, test } from "bun:test"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { dashboardSummaryPages } from "../src/dashboardSummary.ts"
import {
  PANE_DIGEST_CHARACTERS,
  PANE_FIELD_CHARACTERS,
  PANE_TEXT_CHARACTERS,
} from "../src/paneFields.ts"
import {
  encodePanePlanPage,
  PANE_PLAN_STATES,
  PANE_PLANS_REQUEST_ARGUMENT,
  type PanePlan,
  type PanePlanPage,
  panePlansRequest,
  parsePanePlanPage,
  parsePanePlansRequest,
} from "../src/panePlanModel.ts"
import { panePlanDigest, panePlansReply, planRow, rememberPanePlans } from "../src/panePlans.ts"
import { planFixture } from "./claudeDashboardPaneFixtures.ts"

/** A valid digest, and a different one, as the wire spells them. */
const DIGEST = "a".repeat(PANE_DIGEST_CHARACTERS)
const OTHER_DIGEST = "b".repeat(PANE_DIGEST_CHARACTERS)
/** The run time and tokens of a plan row, and how they read. */
const ELAPSED_MS = 90_000
const TOKENS = { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
/** Rows of the heaviest encoding, past what one reply holds. */
const HEAVY_ROWS = 12
/** A start past any list, and one past the safe integers. */
const FAR_START = 10_000
const UNSAFE_START = "9007199254740993"

/** A row whose every text is the longest its bound allows and all characters JSON doubles. */
const HEAVIEST_ROW: PanePlan = {
  state: "stopping",
  slug: '"'.repeat(PANE_TEXT_CHARACTERS),
  title: "\\".repeat(PANE_TEXT_CHARACTERS),
  status: '"'.repeat(PANE_FIELD_CHARACTERS),
  progress: '"'.repeat(PANE_FIELD_CHARACTERS),
  elapsed: '"'.repeat(PANE_FIELD_CHARACTERS),
  tokens: '"'.repeat(PANE_FIELD_CHARACTERS),
  note: '"'.repeat(PANE_TEXT_CHARACTERS),
  needs: '"'.repeat(PANE_TEXT_CHARACTERS),
  frees: '"'.repeat(PANE_TEXT_CHARACTERS),
}

/** Keeps `rows` as the engine's latest list and returns the digest that names them. */
function keptRows(rows: readonly PanePlan[]): string {
  const digest = panePlanDigest(rows)
  rememberPanePlans({ digest, rows })
  return digest
}

/** The page the engine answers for one request, parsed. */
function pageReply(digest: string, start: number): PanePlanPage | undefined {
  return parsePanePlanPage(panePlansReply(panePlansRequest(digest, start)) ?? "")
}

/** Each page of the list named `digest`, read from its start until it runs out or stops advancing. */
function pagesOf(digest: string, total: number): PanePlanPage[] {
  const pages: PanePlanPage[] = []
  let start = 0
  while (start < total) {
    const page = pageReply(digest, start)
    if (page === undefined || page.rows.length === 0) {
      throw new Error(`no advance at row ${start}`)
    }
    pages.push(page)
    start += page.rows.length
  }
  return pages
}

/** The state of `overrides` on the fixture plan. */
function stateOf(overrides: Partial<DashboardPlan>): PanePlan["state"] {
  return planRow(planFixture(overrides)).state
}

test("each run the dashboard observes maps to its plan state", () => {
  expect(stateOf({ execution: "running" })).toBe("running")
  expect(stateOf({ execution: "repairing" })).toBe("running")
  expect(stateOf({ execution: "stop requested" })).toBe("stopping")
  expect(stateOf({ execution: "complete" })).toBe("done")
  expect(stateOf({ execution: "failed" })).toBe("failed")
  expect(stateOf({ execution: "interrupted" })).toBe("failed")
  expect(stateOf({ execution: "stopped" })).toBe("stopped")
  expect(stateOf({ execution: "lock unverified" })).toBe("unknown")
})

test("a plan with no run maps by its record: a proposal is pending, else its status says", () => {
  expect(stateOf({ staged: true, status: "Draft — staged" })).toBe("pending")
  expect(stateOf({ staged: true, status: "Pending approval", planningBranch: "plans/a" })).toBe(
    "pending",
  )
  expect(
    stateOf({
      staged: true,
      status: "Unreviewed",
      planningBranch: "plans/a",
      planningAuthoring: true,
    }),
  ).toBe("waiting")
  expect(stateOf({ status: "completed" })).toBe("done")
  expect(stateOf({ status: "failed" })).toBe("failed")
  expect(stateOf({ status: "todo" })).toBe("waiting")
  expect(stateOf({ status: "in_progress" })).toBe("waiting")
  expect(stateOf({ status: "—" })).toBe("waiting")
})

test("unreadable host state reads unknown over any run, and still names its cause", () => {
  expect(stateOf({ invalidRecord: true })).toBe("unknown")
  const unreadable = planRow(planFixture({ execution: "running", readError: "bad read" }))
  expect(unreadable).toMatchObject({ state: "unknown", status: "running" })
  expect(unreadable.note).toBe("unreadable: bad read")
  const checkpoint = planRow(planFixture({ execution: "failed", checkpointError: "bad record" }))
  expect(checkpoint.state).toBe("unknown")
  expect(checkpoint.note).toContain("unreadable state: bad record")
})

test("a row shows its run's label once a run was observed, else the plan's status", () => {
  expect(planRow(planFixture({ status: "todo" })).status).toBe("todo")
  expect(planRow(planFixture({ status: "todo", execution: "stopped" })).status).toBe("stopped")
})

test("a row leaves out what it does not have: a title like the slug, a dash of progress, a clock or spend", () => {
  expect(
    planRow(planFixture({ slug: "0002-same", title: "0002-same", progress: "—", status: "—" })),
  ).toEqual({ state: "waiting", slug: "0002-same", status: "—", action: "start" })
  expect(
    planRow(planFixture({ execution: "running", elapsedMs: ELAPSED_MS, tokens: TOKENS })),
  ).toMatchObject({ elapsed: "1m 30s", tokens: "1.5k tok" })
})

test("a row's note is the causes the summary line names, joined and bounded", () => {
  const plan = planFixture({
    execution: "failed",
    checkpoint: { failureReason: "the gate failed" } as DashboardPlan["checkpoint"],
    readError: "bad read",
  })
  const row = planRow(plan)
  expect(row.note).toBe("the gate failed; unreadable: bad read")
  expect(dashboardSummaryPages([plan])[0]).toEndWith(row.note ?? "")
  const long = planRow(
    planFixture({ readError: "r".repeat(PANE_TEXT_CHARACTERS), checkpointError: "c" }),
  )
  expect(long.note?.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
})

test("a row's status, progress and title stay within their bounds and one line", () => {
  const row = planRow(
    planFixture({
      slug: `slug\n${"s".repeat(PANE_TEXT_CHARACTERS)}`,
      title: `title\n${"t".repeat(PANE_TEXT_CHARACTERS)}`,
      status: `status\n${"u".repeat(PANE_TEXT_CHARACTERS)}`,
      progress: "p".repeat(PANE_TEXT_CHARACTERS),
    }),
  )
  expect(row.slug.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  expect(row.title?.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  expect(row.status.length).toBeLessThanOrEqual(PANE_FIELD_CHARACTERS)
  expect(row.progress?.length).toBeLessThanOrEqual(PANE_FIELD_CHARACTERS)
  expect(JSON.stringify(row)).not.toContain("\\n")
})

test("a digest is lowercase hex of the fixed length the wire takes, and depends on row order", () => {
  const rows = [planRow(planFixture()), planRow(planFixture({ slug: "0002-b" }))]
  const digest = panePlanDigest(rows)
  expect(digest).toHaveLength(PANE_DIGEST_CHARACTERS)
  expect(parsePanePlansRequest(panePlansRequest(digest, 0))).toEqual({ digest, start: 0 })
  expect(panePlanDigest([...rows].reverse())).not.toBe(digest)
})

test("paging the heaviest rows fits each page in one reply, advances every time and loses no row", () => {
  const rows = Array.from({ length: HEAVY_ROWS }, (_, index) => ({
    ...HEAVIEST_ROW,
    slug: `${index}${HEAVIEST_ROW.slug}`.slice(0, PANE_TEXT_CHARACTERS),
  }))
  const digest = keptRows(rows)
  const pages = pagesOf(digest, rows.length)
  expect(pages.length).toBeGreaterThan(1)
  expect(pages.flatMap((page) => page.rows)).toEqual(rows)
  for (const page of pages) {
    expect(encodePanePlanPage(page).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  }
})

test("a page holds as many whole rows as fit: one more would pass the reply bound", () => {
  const rows = Array.from({ length: HEAVY_ROWS }, () => HEAVIEST_ROW)
  const digest = keptRows(rows)
  const [first] = pagesOf(digest, rows.length)
  const fuller = { ...first, rows: [...first.rows, HEAVIEST_ROW] }
  expect(encodePanePlanPage(fuller).length).toBeGreaterThan(MAX_COMMAND_TEXT_CHARS)
})

test("a digest that is not the kept one gets no rows and the kept digest, and a start past the end no rows", () => {
  const rows = [planRow(planFixture())]
  const digest = keptRows(rows)
  expect(pageReply(OTHER_DIGEST, 0)).toEqual({ digest, start: 0, rows: [] })
  expect(pageReply(digest, 1)).toEqual({ digest, start: 1, rows: [] })
  expect(pageReply(digest, FAR_START)).toEqual({ digest, start: FAR_START, rows: [] })
  expect(pageReply(digest, 0)?.rows).toEqual(rows)
})

test("the kept rows are the latest ones: a newer list makes the older digest stale", () => {
  const older = keptRows([planRow(planFixture())])
  const newer = keptRows([planRow(planFixture({ slug: "0002-newer" }))])
  expect(pageReply(older, 0)).toEqual({ digest: newer, start: 0, rows: [] })
})

test("only a page request's exact form is parsed", () => {
  const argument = PANE_PLANS_REQUEST_ARGUMENT
  for (const args of [
    "",
    argument,
    `${argument} ${DIGEST}`,
    `${argument} ${DIGEST} 1 2`,
    `${argument}  ${DIGEST} 1`,
    `${argument} ${DIGEST} `,
    `${argument} ${DIGEST} -1`,
    `${argument} ${DIGEST} 01`,
    `${argument} ${DIGEST} 1.5`,
    `${argument} ${DIGEST} 1e3`,
    `${argument} ${DIGEST} ${UNSAFE_START}`,
    `${argument} ${DIGEST.toUpperCase()} 1`,
    `${argument} ${DIGEST.slice(1)} 1`,
    `${argument} ${DIGEST}0 1`,
    `--pane ${DIGEST} 1`,
  ]) {
    expect(parsePanePlansRequest(args)).toBeUndefined()
    expect(panePlansReply(args)).toBeUndefined()
  }
  expect(parsePanePlansRequest(panePlansRequest(DIGEST, 1))).toEqual({ digest: DIGEST, start: 1 })
})

test("a reply that is not a page of plan rows is refused, whatever its shape", () => {
  const row: PanePlan = { state: "done", slug: "0001-a", status: "complete" }
  const page = { digest: DIGEST, start: 0, rows: [row] }
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const longField = "f".repeat(PANE_FIELD_CHARACTERS + 1)
  const withRow = (overrides: Record<string, unknown>) =>
    JSON.stringify({ ...page, rows: [{ ...row, ...overrides }] })
  for (const text of [
    "not json",
    "[]",
    JSON.stringify({ ...page, extra: true }),
    JSON.stringify({ digest: DIGEST, start: 0 }),
    JSON.stringify({ ...page, digest: "ABC" }),
    JSON.stringify({ ...page, start: -1 }),
    JSON.stringify({ ...page, start: 1.5 }),
    JSON.stringify({ ...page, rows: "row" }),
    JSON.stringify({ ...page, rows: ["row"] }),
    withRow({ state: "paused" }),
    withRow({ slug: overlong }),
    withRow({ slug: 1 }),
    withRow({ title: overlong }),
    withRow({ status: longField }),
    withRow({ status: undefined }),
    withRow({ progress: longField }),
    withRow({ elapsed: longField }),
    withRow({ tokens: longField }),
    withRow({ note: overlong }),
    withRow({ owner: "x" }),
  ]) {
    expect(parsePanePlanPage(text)).toBeUndefined()
  }
  expect(parsePanePlanPage(JSON.stringify(page))).toEqual(page)
})

test("every plan state survives its page's encoding", () => {
  const rows = PANE_PLAN_STATES.map((state) => ({ state, slug: state, status: state }))
  const page = { digest: DIGEST, start: 0, rows }
  expect(parsePanePlanPage(encodePanePlanPage(page))).toEqual(page)
})
