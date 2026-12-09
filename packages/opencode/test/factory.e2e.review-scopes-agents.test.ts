import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { AgentReport } from "@makina/core/cardAgents.ts"
import { MAX_SCOPE_CHANGED_LINES } from "@makina/core/taskReviewScopes.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK_PACKET = "0101-add-math-functions"

/** Changed lines of one task's change: two full scopes and half of a third. */
const CHANGED_LINES = MAX_SCOPE_CHANGED_LINES * 2 + MAX_SCOPE_CHANGED_LINES / 2

/** The scope id a review packet names. */
const SCOPE_ID = /"review_id": "(?<id>[^"]+)"/u

test(
  "a scoped review round shows one reviewer row per scope on the task's card, each running and then done",
  async () => {
    const rows: { task: string; agent: AgentReport }[] = []
    const h = await harness(
      "review-scopes-agents",
      "true",
      {
        develop: async ({ prompt }) => {
          const worktree = checkoutOf(prompt)
          await mkdir(join(worktree, "src"), { recursive: true })
          const source = Array.from(
            { length: CHANGED_LINES },
            (_unused, index) => `export const v${index} = ${index}`,
          ).join("\n")
          await writeFile(join(worktree, "src", "mathmod.ts"), `${source}\n`)
          return "Wrote the module; Done when exit 0."
        },
        review: ({ task, prompt }) => {
          if (task !== TASK_PACKET) {
            return verdictReply("ACCEPT")
          }
          const scope = SCOPE_ID.exec(prompt)?.groups?.id
          return verdictReply("ACCEPT", [], undefined, scope)
        },
      },
      {
        onTaskStage: (event) => {
          if ("agent" in event) {
            rows.push({ task: event.task, agent: event.agent })
          }
        },
      },
    )
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    const reviewers = rows.filter(({ agent }) => agent.kind === "role" && agent.role === "reviewer")
    const scoped = reviewers.filter(({ agent }) => agent.note?.startsWith("scope "))
    const sessions = [...new Set(scoped.map(({ agent }) => agent.id))]
    // Every scope, the cross-cutting one included, has its own reviewer session and so its own row.
    expect(sessions.length).toBeGreaterThan(2)
    const notes = sessions.map((id) => scoped.find(({ agent }) => agent.id === id)?.agent.note)
    expect(new Set(notes).size).toBe(sessions.length)
    expect(notes.some((note) => note?.endsWith("cross-cutting"))).toBe(true)
    for (const id of sessions) {
      const states = scoped.filter(({ agent }) => agent.id === id).map(({ agent }) => agent.state)
      expect(states).toEqual(["running", "done"])
    }
    expect(new Set(scoped.map(({ task }) => task)).size).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task's gate shows as a gate row of its card, running and then done, and a developer and a reviewer show as role rows",
  async () => {
    const rows: { task: string; agent: AgentReport }[] = []
    const h = await harness(
      "gate-rows",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      {
        onTaskStage: (event) => {
          if ("agent" in event) {
            rows.push({ task: event.task, agent: event.agent })
          }
        },
      },
    )
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    const gates = rows.filter(({ agent }) => agent.kind === "gate")
    expect(gates.length).toBeGreaterThan(0)
    expect(gates.map(({ agent }) => agent.state)).toContain("running")
    expect(gates.at(-1)?.agent.state).toBe("done")
    const roles = new Set(
      rows.filter(({ agent }) => agent.kind === "role").map(({ agent }) => agent.role),
    )
    expect(roles.has("developer")).toBe(true)
    expect(roles.has("reviewer")).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
