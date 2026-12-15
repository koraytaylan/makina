/** The agents of a card in a run's stage record: what an agent report changes, a stage change prunes and a file keeps. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { AgentReport } from "../src/cardAgents.ts"
import type { TaskAgentEvent, TaskStageEvent } from "../src/factoryTypes.ts"
import {
  readStageRecord,
  recordedStage,
  type StageRecord,
  stageRecorder,
  stageRecordPath,
} from "../src/stageRecord.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-stage-agents-")

const PLAN = "0001-add-widget"
const EMPTY: StageRecord = { cards: {}, recent: [] }
const FIRST_AT = 1000
const NEXT_AT = 1001
const LATER_AT = 1002
const LAST_AT = 1003
const POLL_INTERVAL_MS = 5

/** A stage event of the fixture plan in `root`. */
function stageEvent(root: string, fields: Partial<TaskStageEvent> = {}): TaskStageEvent {
  return { root, plan: PLAN, task: "widget", stage: "develop", at: FIRST_AT, ...fields }
}

/** The run's record once `holds` of it; the caller bounds the wait. */
async function recordWhen(
  root: string,
  holds: (record: StageRecord) => boolean,
): Promise<StageRecord> {
  const record = await readStageRecord(root, PLAN)
  if (record && holds(record)) {
    return record
  }
  await Bun.sleep(POLL_INTERVAL_MS)
  return recordWhen(root, holds)
}

/** An agent report of the fixture plan's task in `root`. */
function agentEvent(root: string, agent: Partial<AgentReport> = {}, at = FIRST_AT): TaskAgentEvent {
  const row: AgentReport = {
    id: "s1",
    kind: "role",
    role: "reviewer",
    state: "running",
    at,
    ...agent,
  }
  return { root, plan: PLAN, task: "widget", agent: row, at }
}

test("an agent report changes only its card's agents", () => {
  const staged = recordedStage(
    EMPTY,
    stageEvent("/run", { note: "round 1", model: "fake/developer" }),
  )
  const reported = recordedStage(staged, agentEvent("/run", { note: "scope 1 of 2" }, NEXT_AT))
  expect(reported.cards.widget).toEqual({
    ...staged.cards.widget,
    agents: [
      {
        id: "s1",
        kind: "role",
        role: "reviewer",
        state: "running",
        at: NEXT_AT,
        startedAt: NEXT_AT,
        note: "scope 1 of 2",
      },
    ],
  })
  expect(reported.recent).toEqual(staged.recent)
  expect(Object.keys(reported.cards)).toEqual(["widget"])
})

test("an agent report of a card with no stage is dropped", () => {
  const record = recordedStage(EMPTY, agentEvent("/run"))
  expect(record).toEqual(EMPTY)
})

test("a stage change prunes the card's agents, and the same stage reported again keeps them", () => {
  const staged = recordedStage(EMPTY, stageEvent("/run", { stage: "review" }))
  const rows = [
    agentEvent("/run", { id: "done", state: "done" }),
    agentEvent("/run", { id: "failed", state: "failed" }),
    agentEvent("/run", { id: "live", state: "running" }),
  ].reduce(recordedStage, staged)
  const same = recordedStage(rows, stageEvent("/run", { stage: "review", at: FIRST_AT + 1 }))
  expect((same.cards.widget.agents ?? []).map((row) => row.id)).toEqual(["done", "failed", "live"])
  const next = recordedStage(rows, stageEvent("/run", { stage: "land", at: LATER_AT }))
  expect((next.cards.widget.agents ?? []).map((row) => row.id)).toEqual(["failed", "live"])
  const last = recordedStage(next, stageEvent("/run", { stage: "teardown", at: LAST_AT }))
  expect((last.cards.widget.agents ?? []).map((row) => row.id)).toEqual(["live"])
  const empty = recordedStage(
    recordedStage(staged, agentEvent("/run", { state: "done" })),
    stageEvent("/run", { stage: "land", at: LATER_AT }),
  )
  expect("agents" in empty.cards.widget).toBe(false)
})

test("a recorder keeps an agent report in the file, and drops one for a card with no stage", async () => {
  const root = await scratch()
  const record = stageRecorder(() => undefined)
  record(agentEvent(root))
  record(stageEvent(root))
  record(agentEvent(root, { note: "takeover" }, NEXT_AT))
  const read = await within(
    recordWhen(root, (value) => value.cards.widget.agents !== undefined),
    "the agent report to be recorded",
  )
  expect(read.recent).toHaveLength(1)
  expect(read.cards.widget.agents).toEqual([
    {
      id: "s1",
      kind: "role",
      role: "reviewer",
      state: "running",
      at: NEXT_AT,
      startedAt: NEXT_AT,
      note: "takeover",
    },
  ])
})

test("a record written before cards had agents reads as it is, and a card with malformed agents reads as no record", async () => {
  const root = await scratch()
  const path = stageRecordPath(root, PLAN)
  await mkdir(dirname(path), { recursive: true })
  const old = { cards: { widget: { stage: "gate", at: FIRST_AT } }, recent: [] }
  await writeFile(path, JSON.stringify(old))
  expect(await readStageRecord(root, PLAN)).toEqual(old)
  const bad = [{ id: "s1", kind: "robot", role: "reviewer", state: "running", at: FIRST_AT }]
  await writeFile(
    path,
    JSON.stringify({ cards: { widget: { stage: "gate", at: FIRST_AT, agents: bad } }, recent: [] }),
  )
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
  await writeFile(
    path,
    JSON.stringify({ cards: { widget: { stage: "gate", at: FIRST_AT, agents: "x" } }, recent: [] }),
  )
  expect(await readStageRecord(root, PLAN)).toBeUndefined()
})

test("same-stage output preserves the stage clock and does not flood recent events", () => {
  const start = recordedStage(EMPTY, stageEvent("/run", { stage: "gate", at: FIRST_AT }))
  const updated = recordedStage(
    start,
    stageEvent("/run", { stage: "gate", logKind: "output", note: "line 1", at: LATER_AT }),
  )
  expect(updated.cards.widget.at).toBe(FIRST_AT)
  expect(updated.recent).toHaveLength(1)
  expect(updated.cards.widget.log?.map((line) => line.text)).toEqual(["gate", "line 1"])
})
