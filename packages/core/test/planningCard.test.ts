/** The planning card's reducer and port: phases and role rows in, the card out, with untrusted text bounded to a line. */
import { expect, test } from "bun:test"
import process from "node:process"
import {
  openPlanningCard,
  planningCard,
  planningCardId,
  reducedPlanningCard,
  WAITING_FOR_CHAT_NOTE,
  WAITING_FOR_CHAT_PHASE,
} from "../src/planningCard.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  workCardIssue,
} from "../src/workCardShape.ts"
import { readWorkCards } from "../src/workCards.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { pollUntil } from "./timing.ts"
import { CARD_START, EVENT_GAP_MS } from "./workCardFixture.ts"

registerPlanningBranchFixtures()

const WRITER = { pid: process.pid, startedAt: CARD_START }
const START = { sessionId: "ses_1", objective: "Build math" }
const LATER = CARD_START + EVENT_GAP_MS
const POLLS = { attempts: 500, intervalMs: 10 }

test("a planning card starts in its discovery with no rows, titled with the objective on one bounded line", () => {
  const card = planningCard(START, CARD_START, WRITER)
  expect(card).toEqual({
    id: planningCardId("ses_1"),
    kind: "planning",
    title: "Build math",
    stage: "discovering",
    startedAt: CARD_START,
    updatedAt: CARD_START,
    rows: [],
    writer: WRITER,
  })
  const long = planningCard(
    { ...START, objective: `${"o".repeat(MAX_WORK_TEXT_CHARACTERS)}\nsecond` },
    CARD_START,
    WRITER,
  )
  expect(long.title.length).toBeLessThanOrEqual(MAX_WORK_TEXT_CHARACTERS)
  expect(workCardIssue(long)).toBeUndefined()
})

test("a phase is the stage, with the plan count or the ready branch as its note, and a plain phase drops the note", () => {
  let card = planningCard(START, CARD_START, WRITER)
  card = reducedPlanningCard(
    card,
    { kind: "phase", phase: { phase: "authoring", plans: 2 } },
    LATER,
  )
  expect(card).toMatchObject({ stage: "authoring", note: "2 plans" })
  card = reducedPlanningCard(
    card,
    { kind: "phase", phase: { phase: "ready", branch: "plans/m" } },
    LATER,
  )
  expect(card).toMatchObject({ stage: "ready", note: "plans/m" })
  card = reducedPlanningCard(card, { kind: "phase", phase: { phase: "deciding" } }, LATER)
  expect(card.stage).toBe("deciding")
  expect(card.note).toBeUndefined()
  expect(reducedPlanningCard(card, { kind: "phase", phase: undefined }, LATER)).toEqual(card)
})

test("a phase's own note is the card's note on one bounded line, and the next phase replaces it", () => {
  let card = planningCard(START, CARD_START, WRITER)
  card = reducedPlanningCard(card, { kind: "phase", phase: WAITING_FOR_CHAT_PHASE }, LATER)
  expect(card).toMatchObject({ stage: "deciding", note: WAITING_FOR_CHAT_NOTE })
  expect(WAITING_FOR_CHAT_NOTE).toBe("waiting for this chat")
  const long = reducedPlanningCard(
    card,
    {
      kind: "phase",
      phase: { phase: "deciding", note: `${"n".repeat(MAX_WORK_NOTE_CHARACTERS)}\nmore` },
    },
    LATER,
  )
  expect(long.note?.length).toBeLessThanOrEqual(MAX_WORK_NOTE_CHARACTERS)
  expect(workCardIssue(long)).toBeUndefined()
  card = reducedPlanningCard(
    card,
    { kind: "phase", phase: { phase: "authoring", plans: 1 } },
    LATER,
  )
  expect(card).toMatchObject({ stage: "authoring", note: "1 plan" })
})

test("a role waits, runs with its model, then is done or failed with its reason on one line", () => {
  let card = planningCard(START, CARD_START, WRITER)
  card = reducedPlanningCard(card, { kind: "role-queued", id: "role:1", name: "Discovery" }, LATER)
  card = reducedPlanningCard(card, { kind: "role-queued", id: "role:2", name: "Author" }, LATER)
  expect(card.rows.map((row) => row.state)).toEqual(["queued", "queued"])
  card = reducedPlanningCard(card, { kind: "role-running", id: "role:1", model: "p/a" }, LATER)
  card = reducedPlanningCard(card, { kind: "role-running", id: "role:2", model: "p/b" }, LATER)
  expect(card.model).toBe("p/a")
  card = reducedPlanningCard(card, { kind: "role-ended", id: "role:1" }, LATER)
  card = reducedPlanningCard(
    card,
    { kind: "role-ended", id: "role:2", failure: "the model\nwas lost" },
    LATER,
  )
  expect(card.rows[0]).toMatchObject({ state: "done", startedAt: LATER, endedAt: LATER })
  expect(card.rows[1]).toMatchObject({ state: "failed", note: "the model was lost" })
  expect(workCardIssue(card)).toBeUndefined()
})

test("a report for a row the card does not have changes nothing", () => {
  const card = planningCard(START, CARD_START, WRITER)
  expect(
    reducedPlanningCard(card, { kind: "role-running", id: "role:9", model: "m" }, LATER).rows,
  ).toEqual([])
  expect(reducedPlanningCard(card, { kind: "role-ended", id: "role:9" }, LATER).rows).toEqual([])
})

test("an opened port saves its card once bound, numbers its rows, and removes the card at the end", async () => {
  const root = await fixture()
  const logs: string[] = []
  const port = openPlanningCard(START, (message) => logs.push(message))
  port.bind(root)
  const discovery = port.role("Discovery")
  discovery.running("p/a")
  discovery.ended()
  port.role("Author").ended("failed")
  port.phase({ phase: "authoring", plans: 1 })
  await pollUntil(async () => (await readWorkCards(root)).cards[0]?.stage === "authoring", POLLS)
  const [stored] = (await readWorkCards(root)).cards
  expect(stored?.rows.map((row) => `${row.id} ${row.state}`)).toEqual([
    "role:1 done",
    "role:2 failed",
  ])
  await port.end()
  expect((await readWorkCards(root)).cards).toEqual([])
  expect(logs).toEqual([])
})
