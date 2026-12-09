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

/** The host's sentence for a stopped session, as the mod's answer quotes it. */
const STOP_SENTENCE = "the session was stopped and nobody has sent input since"

/** The mod's answers for a stopped session: the kind it states, whatever the cut left of the host's words. */
const STOPPED_ANSWERS: readonly [string, string][] = [
  ["quotes the host's sentence", `refused: ${STOP_SENTENCE}`],
  ["lost the host's sentence to its cut", "refused: the host said more than an answer carries"],
]

/** How many spawns the host refused before the one that started. */
const REFUSED_SPAWNS = 3

/** Denials that state no kind, so each is a plain one whatever its words say. */
const PLAIN_DENIALS: readonly [string, string][] = [
  [
    "another sentence of the host that shares the stop's first words",
    "--configure-git: incomplete startup artifacts; the session was stopped rather than run with unsigned commits",
  ],
  ["the stop's own sentence from a mod that states no kind", `refused: ${STOP_SENTENCE}`],
]

const scratch = scratchDirectories("claude-role-agent-session-stop-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

test.each(STOPPED_ANSWERS)(
  "a spawn the session's stop refuses waits, tells the person once, and starts once the stop lifts, when the answer's reason %s",
  async (_title, reason) => {
    const h = await agentHarness(scratch, { timing: { stoppedPollMs: 1, admissionWindowMs: 5 } })
    harnesses.push(h)
    const stopped = { outcome: "denied", kind: "session-stopped", reason } as const
    h.mod.script("role.spawn", ...Array.from({ length: REFUSED_SPAWNS }, () => stopped))
    const sessionId = await agentRole(h)
    await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
    expect((await spawnedAgent(h)).id).toBeDefined()
    expect(h.mod.requestsOf("role.spawn").length).toBeGreaterThan(REFUSED_SPAWNS)
    expect(h.notices.filter((notice) => notice.includes("paused"))).toHaveLength(1)
  },
)

test.each(PLAIN_DENIALS)(
  "a denial that states no kind fails the role's start at once and nothing waits on it: %s",
  async (_title, reason) => {
    const h = await agentHarness(scratch, { timing: { stoppedPollMs: 1 } })
    harnesses.push(h)
    h.mod.script("role.spawn", { outcome: "denied", reason })
    const sessionId = await agentRole(h)
    await expect(
      h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" }),
    ).rejects.toThrow(`the host did not start a role's agent: ${reason}`)
    expect(h.mod.requestsOf("role.spawn")).toHaveLength(1)
    expect(h.notices.filter((notice) => notice.includes("paused"))).toEqual([])
  },
)
