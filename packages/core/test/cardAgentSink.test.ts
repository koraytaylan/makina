/** The sink an agent report goes through: the feed, the journal, and a listener that cannot change the work. */
import { expect, test } from "bun:test"
import type { AgentReport } from "../src/cardAgents.ts"
import type { TaskCardEvent } from "../src/factoryTypes.ts"
import { withJournal } from "../src/journal.ts"
import { cardAgentSink } from "../src/taskStages.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"

const AT = 1000

const AGENT: AgentReport = {
  id: "s1",
  kind: "role",
  role: "reviewer",
  note: "scope 1 of 2",
  model: "fake/reviewer",
  state: "running",
  at: AT,
}

test("a report reaches the listener as an agent event of its card and is journaled once", async () => {
  const events: TaskCardEvent[] = []
  const journal = await testJournal()
  const sink = cardAgentSink({
    root: "/repo",
    plan: "0001-plan",
    card: "widget",
    onTaskStage: (event) => events.push(event),
    log: () => undefined,
  })
  await withJournal(journal, () => sink?.(AGENT))
  expect(events).toEqual([
    { root: "/repo", plan: "0001-plan", task: "widget", agent: AGENT, at: AT },
  ])
  const entries = await journalOfType(journal.directory, "agent")
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({
    plan: "0001-plan",
    task: "widget",
    id: "s1",
    kind: "role",
    role: "reviewer",
    state: "running",
    note: "scope 1 of 2",
  })
})

test("a listener that throws is logged and changes nothing, and no listener means no sink", () => {
  const logs: string[] = []
  const sink = cardAgentSink({
    root: "/repo",
    plan: "0001-plan",
    card: "widget",
    onTaskStage: () => {
      throw new Error("board unavailable")
    },
    log: (line) => logs.push(line),
  })
  expect(() => sink?.(AGENT)).not.toThrow()
  expect(logs).toEqual(["task widget: the reviewer agent report failed: board unavailable"])
  expect(
    cardAgentSink({ root: "/repo", plan: "0001-plan", card: "widget", log: () => undefined }),
  ).toBeUndefined()
})
