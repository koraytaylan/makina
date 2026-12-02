/** A person's stop of the session: the host starts no agent until someone sends input, and no role pays for that. */
import { afterEach, expect, test } from "bun:test"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

const STOPPED = {
  outcome: "denied",
  reason: "refused: the session was stopped and nobody has sent input since",
} as const

const scratch = scratchDirectories("claude-role-agent-session-stop-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

test("a spawn the session's stop refuses waits, tells the person once, and starts once the stop lifts", async () => {
  const h = await agentHarness(scratch, { timing: { stoppedPollMs: 1, admissionWindowMs: 5 } })
  harnesses.push(h)
  h.mod.script("role.spawn", STOPPED, STOPPED, STOPPED)
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  expect((await spawnedAgent(h)).id).toBeDefined()
  expect(h.mod.requestsOf("role.spawn").length).toBeGreaterThan(STOPPED_ANSWERS)
  expect(h.notices.filter((notice) => notice.includes("paused"))).toHaveLength(1)
})

/** How many spawns the host refused before the one that started. */
const STOPPED_ANSWERS = 3
