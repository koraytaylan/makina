/** The agents of a card: how a report lands, what a stage change keeps, the bound and the fail-closed guard. */
import { expect, test } from "bun:test"
import {
  type AgentReport,
  afterStageChange,
  type CardAgent,
  isCardAgent,
  isCardAgents,
  MAX_CARD_AGENT_TEXT_CHARACTERS,
  MAX_CARD_AGENTS,
  withAgent,
} from "../src/cardAgents.ts"

const AT = 1000
/** Moments after {@link AT}, named for the order they come in. */
const SECOND = 1010
const THIRD = 1020
const FOURTH = 1030
const LATEST = 1500

/** One report of a role session. */
function role(id: string, state: AgentReport["state"], at = AT, more: Partial<AgentReport> = {}) {
  return { id, kind: "role", role: "reviewer", state, at, ...more } satisfies AgentReport
}

/** One report of a gate. */
function gate(id: string, state: AgentReport["state"], at = AT, more: Partial<AgentReport> = {}) {
  return { id, kind: "gate", role: id, state, at, ...more } satisfies AgentReport
}

/** The rows after the reports, in order. */
function rowsAfter(...reports: AgentReport[]): readonly CardAgent[] {
  return reports.reduce<readonly CardAgent[]>((rows, report) => withAgent(rows, report), [])
}

test("a report appends a row, and a later report of the same agent replaces it where it stands", () => {
  const rows = rowsAfter(role("a", "running"), role("b", "running", SECOND))
  expect(rows.map((row) => row.id)).toEqual(["a", "b"])
  const after = withAgent(rows, role("a", "done", SECOND))
  expect(after.map((row) => `${row.id}:${row.state}`)).toEqual(["a:done", "b:running"])
  expect(rows[0]?.state).toBe("running")
})

test("a role session and a gate of one name are two rows", () => {
  const rows = rowsAfter(role("lint", "running"), gate("lint", "running"))
  expect(rows).toHaveLength(2)
})

test("a row's start is kept through its run, set when it first runs, and new when it runs again", () => {
  const queued = rowsAfter(gate("lint", "queued", AT))
  expect(queued[0]?.startedAt).toBeUndefined()
  const running = withAgent(queued, gate("lint", "running", SECOND))
  expect(running[0]?.startedAt).toBe(SECOND)
  const done = withAgent(running, gate("lint", "done", THIRD))
  expect(done[0]).toMatchObject({ state: "done", at: THIRD, startedAt: SECOND })
  const again = withAgent(done, gate("lint", "running", FOURTH))
  expect(again[0]?.startedAt).toBe(FOURTH)
})

test("a row's text is one bounded line", () => {
  const rows = rowsAfter(
    role("a", "running", AT, {
      note: `scope 1\nof   3 ${"x".repeat(MAX_CARD_AGENT_TEXT_CHARACTERS)}`,
      model: "  fake/model \n",
    }),
  )
  expect(rows[0]?.note?.startsWith("scope 1 of 3 x")).toBe(true)
  expect([...(rows[0]?.note ?? "")]).toHaveLength(MAX_CARD_AGENT_TEXT_CHARACTERS)
  expect(rows[0]?.model).toBe("fake/model")
})

test("a full card drops its oldest ended row first, and never a running row while an ended one exists", () => {
  const reports = Array.from({ length: MAX_CARD_AGENTS }, (_, index) =>
    role(`r${index}`, "running", AT + index),
  )
  const full = rowsAfter(...reports)
  // The oldest row is running; a later one has ended, so that one goes.
  const withEnded = withAgent(full, role("r5", "done", SECOND))
  const next = withAgent(withEnded, role("new", "running", THIRD))
  expect(next).toHaveLength(MAX_CARD_AGENTS)
  expect(next.map((row) => row.id)).not.toContain("r5")
  expect(next.map((row) => row.id)).toContain("r0")
  expect(next.at(-1)?.id).toBe("new")
})

test("a full card of ended rows drops the one that ended longest ago", () => {
  const full = rowsAfter(
    ...Array.from({ length: MAX_CARD_AGENTS }, (_, index) =>
      role(`r${index}`, "failed", AT + MAX_CARD_AGENTS - index),
    ),
  )
  const next = withAgent(full, role("new", "running", LATEST))
  expect(next.map((row) => row.id)).not.toContain(`r${MAX_CARD_AGENTS - 1}`)
  expect(next).toHaveLength(MAX_CARD_AGENTS)
})

test("a full card of queued and running rows drops its oldest one to take a new one", () => {
  const full = rowsAfter(
    ...Array.from({ length: MAX_CARD_AGENTS }, (_, index) =>
      role(`r${index}`, "queued", AT + index),
    ),
  )
  const next = withAgent(full, role("new", "running", LATEST))
  expect(next).toHaveLength(MAX_CARD_AGENTS)
  expect(next.map((row) => row.id)).not.toContain("r0")
})

test("a stage change keeps queued, running and gate rows and drops a role row that ended done", () => {
  const rows = rowsAfter(
    role("queued", "queued"),
    role("running", "running"),
    role("done", "done"),
    gate("lint", "done"),
    gate("test", "failed"),
  )
  expect(afterStageChange(rows).map((row) => row.id)).toEqual(["queued", "running", "lint", "test"])
})

test("a role row that failed or stopped stays for exactly one stage change", () => {
  const rows = rowsAfter(
    role("failed", "failed"),
    role("stopped", "stopped"),
    role("ok", "running"),
  )
  const once = afterStageChange(rows)
  expect(once.map((row) => row.id)).toEqual(["failed", "stopped", "ok"])
  const twice = afterStageChange(once)
  expect(twice.map((row) => row.id)).toEqual(["ok"])
})

test("a row's card keeps no sign of a stage change on a row that has not ended", () => {
  const rows = rowsAfter(role("a", "running"))
  expect(afterStageChange(rows)).toEqual(rows)
})

test("the guard accepts the rows this module makes, read back from JSON", () => {
  const rows = rowsAfter(
    role("a", "running", AT, { note: "scope 1 of 2", model: "m" }),
    gate("lint", "queued"),
  )
  expect(isCardAgents(JSON.parse(JSON.stringify(afterStageChange(rows))))).toBe(true)
  expect(isCardAgents([])).toBe(true)
})

test.each([
  { name: "a row of an unknown kind", row: { ...role("a", "running"), kind: "robot" } },
  { name: "a row of an unknown state", row: { ...role("a", "running"), state: "asleep" } },
  { name: "a row with no id", row: { ...role("a", "running"), id: "" } },
  { name: "a row with a text that is not text", row: { ...role("a", "running"), note: 3 } },
  { name: "a note with a line break", row: { ...role("a", "running"), note: "a\nb" } },
  {
    name: "a note past the bound",
    row: { ...role("a", "running"), note: "x".repeat(MAX_CARD_AGENT_TEXT_CHARACTERS + 1) },
  },
  { name: "a clock that is not a number", row: { ...role("a", "running"), at: "now" } },
  { name: "a key it does not know", row: { ...role("a", "running"), extra: 1 } },
  { name: "a carried mark that is not true", row: { ...role("a", "failed"), carried: false } },
  { name: "a value that is no record", row: "a" },
])("the guard refuses $name", ({ row }) => {
  expect(isCardAgent(row)).toBe(false)
  expect(isCardAgents([row])).toBe(false)
})

test("the guard refuses a list past the bound, a list that is not a list and a row twice", () => {
  const rows = Array.from({ length: MAX_CARD_AGENTS + 1 }, (_, index) =>
    role(`r${index}`, "running"),
  )
  expect(isCardAgents(rows)).toBe(false)
  expect(isCardAgents({})).toBe(false)
  expect(isCardAgents([role("a", "running"), role("a", "done")])).toBe(false)
})

test("normalizes agent ids to one line and validates bounds by Unicode code points", () => {
  const astral = "𝄞".repeat(MAX_CARD_AGENT_TEXT_CHARACTERS)
  expect(astral.length).toBe(MAX_CARD_AGENT_TEXT_CHARACTERS * 2)
  expect(isCardAgent({ ...role("a", "running"), note: astral })).toBe(true)
  expect(isCardAgent({ ...role("a", "running"), note: `${astral}x` })).toBe(false)
  const [row] = rowsAfter(role("  agent\nid\t1  ", "running", AT))
  expect(row?.id).toBe("agent id 1")
})
