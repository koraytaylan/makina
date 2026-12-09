/** The bounds of the Now view: how much it holds, and that what it cuts it counts. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import {
  MAX_NOW_AGENTS,
  MAX_NOW_BLOCKS,
  MAX_NOW_FAILURES,
  MAX_NOW_ROWS,
  NOW_FAILURE_CHARACTERS,
  NOW_TITLE_CHARACTERS,
} from "../src/nowViewBounds.ts"
import {
  agent,
  cardsOf,
  inputs,
  NOW,
  only,
  plan,
  run,
  saved,
  section,
  stage,
  task,
} from "./nowViewFixture.ts"

const MORE_PLANS = 4
const WAITING_TASKS = 20
const AGENTS = 30
/** The states the agents of a busy card take in turn: half of them have ended. */
const AGENT_STATES = ["done", "running"] as const
const EXTRA_FAILURES = 3
const LONG = 300

test("past the bound the blocks are counted, never listed", () => {
  const plans = Array.from({ length: MAX_NOW_BLOCKS + MORE_PLANS }, (_, index) =>
    plan(`p${index}`, {
      execution: "running",
      checkpoint: saved(`p${index}`, { phase: "running" }),
      tasks: [task("t1", { status: "in_progress" })],
    }),
  )
  const view = nowView(inputs({ plans }), NOW)
  expect(view.blocks).toHaveLength(MAX_NOW_BLOCKS)
  expect(view.moreBlocks).toBe(MORE_PLANS)
})

test("a long list of rows holds its bound and says how many it cut", () => {
  const tasks = Array.from({ length: WAITING_TASKS }, (_, index) =>
    task(`w${index}`, { dependsOn: ["t0"] }),
  )
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a"),
          tasks: [task("t0", { status: "in_progress" }), ...tasks],
        }),
      ],
    }),
    NOW,
  )
  const rows = section(only(view), "up-next")
  expect(rows?.kind === "rows" && rows.rows).toHaveLength(MAX_NOW_ROWS)
  expect(rows?.count).toBe(WAITING_TASKS)
  expect(rows?.more).toBe(WAITING_TASKS - MAX_NOW_ROWS)
})

test("a card holds its bound of agents, the ended ones dropped first, and counts the rest", () => {
  const agents = Array.from({ length: AGENTS }, (_, index) =>
    agent(`a${index}`, { state: AGENT_STATES[index % AGENT_STATES.length] ?? "running" }),
  )
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a"),
          tasks: [task("t1", { status: "in_progress" })],
        }),
      ],
      runs: [run("0001-a", { t1: stage("develop", { agents }) })],
    }),
    NOW,
  )
  const [card] = cardsOf(only(view), "working")
  expect(card?.agents).toHaveLength(MAX_NOW_AGENTS)
  expect(card?.moreAgents).toBe(AGENTS - MAX_NOW_AGENTS)
  expect(card?.agents.filter((row) => row.state === "running")).toHaveLength(
    AGENTS / AGENT_STATES.length,
  )
})

test("text from a tracker or a failure is one bounded line", () => {
  const title = `${"x".repeat(LONG)}\nsecond line`
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          title,
          execution: "running",
          checkpoint: saved("0001-a"),
          tasks: [task("t1", { title, status: "in_progress" })],
        }),
      ],
      failures: Array.from(
        { length: MAX_NOW_FAILURES + EXTRA_FAILURES },
        () => `${"y".repeat(LONG)}\nmore`,
      ),
    }),
    NOW,
  )
  const block = only(view)
  expect(block.subject.title.length).toBeLessThanOrEqual(NOW_TITLE_CHARACTERS)
  expect(block.subject.title).not.toContain("\n")
  expect(cardsOf(block, "working")[0]?.title.length).toBeLessThanOrEqual(NOW_TITLE_CHARACTERS)
  expect(view.failures).toHaveLength(MAX_NOW_FAILURES)
  for (const line of view.failures) {
    expect(line.length).toBeLessThanOrEqual(NOW_FAILURE_CHARACTERS)
    expect(line).not.toContain("\n")
  }
})
