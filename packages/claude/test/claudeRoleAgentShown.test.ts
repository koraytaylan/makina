/** What a role waits for before its agent runs, on the Now view: a stopped session and a free slot. */
import { afterEach, expect, test } from "bun:test"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, STEP_WAIT_MS } from "@makina/core/test/timing.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

const POLLS = { attempts: 500, intervalMs: 10 }
const scratch = scratchDirectories("claude-role-agent-shown-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

/** The first view of the harness's checkout `holds` accepts, else the last one read. */
async function viewOnce(h: AgentHarness, holds: (view: NowView) => boolean): Promise<NowView> {
  let view = await loadNowView(h.checkout, { work: undefined })
  await pollUntil(async () => {
    view = await loadNowView(h.checkout, { work: undefined })
    return holds(view)
  }, POLLS)
  return view
}

test(
  "a session a person stopped shows as waiting for them until input lifts the stop",
  async () => {
    const h = await agentHarness(scratch, { timing: { stoppedPollMs: 5, admissionWindowMs: 5 } })
    harnesses.push(h)
    const denial = { outcome: "denied", kind: "session-stopped", reason: "stopped" } as const
    h.mod.script("role.spawn", ...Array.from({ length: 100 }, () => denial))
    const sessionId = await agentRole(h)
    await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
    const shown = await viewOnce(h, (view) => view.blocks.length > 0)
    expect(shown.state).toBe("needs you")
    expect(shown.blocks[0]?.sentence).toContain("Send any message here and the run continues.")
    expect((await spawnedAgent(h)).id).toBeDefined()
    expect((await viewOnce(h, (view) => view.blocks.length === 0)).blocks).toEqual([])
  },
  STEP_WAIT_MS,
)

test(
  "a role that waits for a free agent slot says so until it starts",
  async () => {
    const h = await agentHarness(scratch, { ceiling: 1, timing: { admissionWindowMs: 5 } })
    harnesses.push(h)
    const first = await agentRole(h)
    const second = await agentRole(h)
    const agent = await promptedAgent(h, first)
    await h.api.prompt({ [SESSION_ID_FIELD]: second, text: "second", id: "msg_2" })
    const shown = await viewOnce(h, (view) => view.blocks.length > 0)
    expect(shown.blocks[0]?.headline).toBe("Waiting for an agent slot")
    expect(shown.blocks[0]?.sentence).toContain("1 agent")
    h.mod.endTurn(agent.id, { text: "done" })
    expect((await spawnedAgent(h, 2)).id).toBeDefined()
    expect((await viewOnce(h, (view) => view.blocks.length === 0)).blocks).toEqual([])
  },
  STEP_WAIT_MS,
)
