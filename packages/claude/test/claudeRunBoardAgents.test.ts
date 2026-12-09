/** The agents of a card on the run board: kept through the stage reports and pruned by a stage change. */
import { beforeEach, expect, test } from "bun:test"
import type { AgentReport } from "@makina/core/cardAgents.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import {
  boardKey,
  RUN_BOARD_AGENTS_REGISTRY_NAME,
  RUN_BOARD_REGISTRY_NAME,
  recordTaskStage,
  runBoardView,
} from "../src/runBoard.ts"
import { dashboardTask, planFixture } from "./claudeDashboardPaneFixtures.ts"

const ROOT = "/repo"
const PLAN = "0001-add-widget"
const TASK = "T1"
const STARTED_AT = 1000
const AGENT_AT = 1001
const LATER_AT = 1002
const LAST_AT = 1003

beforeEach(() => {
  reloadSafeRegistry(RUN_BOARD_REGISTRY_NAME, () => new Map()).clear()
  reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map()).clear()
})

/** One stage report of the task. */
function stage(name: string, at: number, note?: string) {
  recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage: name, at, ...(note && { note }) })
}

/** One agent report of the task. */
function agent(
  id: string,
  state: AgentReport["state"],
  at: number,
  kind: AgentReport["kind"] = "role",
) {
  const row: AgentReport = { id, kind, role: id, state, at }
  recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, agent: row, at })
}

/** The task's card as the board shows it. */
function card(now = LAST_AT) {
  const run = planFixture({
    slug: PLAN,
    execution: "running",
    tasks: [dashboardTask({ id: TASK })],
  })
  return runBoardView([run], now).get(boardKey(PLAN, TASK))
}

test("an agent report changes only the card's agents", () => {
  stage("review", STARTED_AT, "round 1")
  const before = card()
  agent("s1", "running", AGENT_AT)
  const after = card()
  expect(after?.agents?.map((row) => `${row.id}:${row.state}`)).toEqual(["s1:running"])
  expect({ ...after, agents: undefined }).toEqual({ ...before, agents: undefined })
  expect(after?.log).toEqual(before?.log)
  agent("s1", "done", LATER_AT)
  expect(card()?.agents?.map((row) => row.state)).toEqual(["done"])
})

test("an agent report of a card with no stage is dropped", () => {
  agent("s1", "running", AGENT_AT)
  expect(card()).toBeUndefined()
  stage("review", LATER_AT)
  expect(card()?.agents).toBeUndefined()
})

test("a stage change prunes the agents as the stage record does, and the same stage keeps them", () => {
  stage("review", STARTED_AT)
  agent("done", "done", AGENT_AT)
  agent("failed", "failed", AGENT_AT)
  agent("live", "running", AGENT_AT)
  agent("lint", "done", AGENT_AT, "gate")
  stage("review", LATER_AT, "round 2")
  expect(card()?.agents?.map((row) => row.id)).toEqual(["done", "failed", "live", "lint"])
  stage("land", LATER_AT)
  expect(card()?.agents?.map((row) => row.id)).toEqual(["failed", "live", "lint"])
  stage("teardown", LAST_AT)
  expect(card()?.agents?.map((row) => row.id)).toEqual(["live", "lint"])
})

test("a card whose agents all went reads with none", () => {
  stage("review", STARTED_AT)
  agent("done", "done", AGENT_AT)
  stage("land", LATER_AT)
  expect(card()?.agents).toBeUndefined()
})
