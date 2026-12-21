import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { boundRoleId } from "@makina/claude-guard/hooks/guardSupport.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { ROLE_STOPPED_FILE } from "../src/roleAgentBinding.ts"
import { PROBE_PROMPT, PROBE_TARGET } from "../src/roleAgentProbe.ts"
import { FakeMod } from "./claudeFakeMod.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  promptedAgent,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"

/** The agent a third spawn starts. */
const THIRD_AGENT = 3

/** An admission window that outlasts a refusal on a loaded host, so the prompt reads it. */
const REFUSAL_WINDOW_MS = 10_000

const scratch = scratchDirectories("claude-role-agent-probe-")
const harnesses: AgentHarness[] = []

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
})

async function unproven(release: string | null = "9.9.9", admissionWindowMs = 5) {
  const h = await agentHarness(scratch, {
    mod: new FakeMod({ release }),
    timing: { admissionWindowMs },
  })
  harnesses.push(h)
  return h
}

/** Ends the probe's turn and lets the role's own agent start. */
async function passProbe(h: AgentHarness, refusals = 1) {
  const probe = await spawnedAgent(h)
  h.mod.refusals = refusals
  h.mod.endTurn(probe.id, { text: "done" })
  return probe
}

/** Progress notices a role's start or a slot wait posts; they are not warnings. */
const PROGRESS_NOTICE =
  /^(?:Starting |Waiting for a free host agent slot|Checking the role|Stopping a role)/u

/** The probe's warnings: progress notices (a role's start, a wait for a slot) are not warnings. */
function warnings(notices: readonly string[]): string[] {
  return notices.filter((notice) => !PROGRESS_NOTICE.test(notice))
}

test("a proven build runs no probe and warns of nothing", async () => {
  const h = await agentHarness(scratch)
  harnesses.push(h)
  await promptedAgent(h, await agentRole(h))
  expect(h.mod.agents).toHaveLength(1)
  expect(warnings(h.notices)).toEqual([])
})

test("an unproven build warns once, probes once, and then starts roles", async () => {
  const h = await unproven()
  const first = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: first, text: "work", id: "msg_1" })
  const probe = await passProbe(h)
  expect(probe.prompts).toEqual([PROBE_PROMPT])
  expect(PROBE_PROMPT).toContain(PROBE_TARGET)
  const agent = await spawnedAgent(h, 2)
  expect(agent.prompts).toEqual(["work"])
  expect(probe.status).toBe("completed")
  const probeBinding = join(h.stateRoot, "by-agent", probe.id)
  expect(existsSync(probeBinding)).toBe(true)
  const retiredId = boundRoleId(readFileSync(probeBinding, "utf8"))
  expect(retiredId).toBeDefined()
  expect(existsSync(join(h.stateRoot, retiredId ?? "", ROLE_STOPPED_FILE))).toBe(true)
  const second = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: second, text: "more", id: "msg_2" })
  expect((await spawnedAgent(h, THIRD_AGENT)).prompts).toEqual(["more"])
  expect(warnings(h.notices)).toHaveLength(1)
  expect(warnings(h.notices)[0]).toContain("9.9.9")
  expect(h.mod.requestsOf("role.refusals")).toHaveLength(1)
})

test("a build that names no release is unproven", async () => {
  const h = await unproven(null)
  await h.api.prompt({ [SESSION_ID_FIELD]: await agentRole(h), text: "work", id: "msg_1" })
  await passProbe(h)
  await spawnedAgent(h, 2)
  expect(warnings(h.notices)[0]).toContain("this build")
})

test("a probe whose hook refused nothing refuses the role, naming the build", async () => {
  const h = await unproven()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "work", id: "msg_1" })
  await passProbe(h, 0)
  await expect(h.api.wait({ [SESSION_ID_FIELD]: sessionId })).rejects.toThrow(
    "role agents failed the start probe on Claude Code 9.9.9: the role's hook refused nothing",
  )
  expect(h.mod.agents).toHaveLength(1)
})

test("a failed probe runs again for the next role, and warns no second time", async () => {
  const h = await unproven()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "work", id: "msg_1" })
  await passProbe(h, 0)
  await expect(h.api.wait({ [SESSION_ID_FIELD]: sessionId })).rejects.toThrow("start probe")
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "work", id: "msg_2" })
  const second = await spawnedAgent(h, 2)
  h.mod.refusals = 1
  h.mod.endTurn(second.id, { text: "done" })
  expect((await spawnedAgent(h, THIRD_AGENT)).prompts).toEqual(["work"])
  expect(warnings(h.notices)).toHaveLength(1)
})

test("a probe the host will not spawn refuses the role and leaves no state", async () => {
  const h = await unproven(undefined, REFUSAL_WINDOW_MS)
  const sessionId = await agentRole(h)
  h.mod.script("role.spawn", { outcome: "denied", reason: "agents are off" })
  const refused = h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "work", id: "msg_1" })
  await expect(refused).rejects.toThrow("agents are off")
  expect(h.mod.agents).toEqual([])
  expect(await readdir(h.stateRoot)).not.toContain(sessionId)
})

test("the Now view says the probe is under way, and why one failed", async () => {
  const h = await unproven()
  const sessionId = await agentRole(h)
  await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "work", id: "msg_1" })
  await spawnedAgent(h)
  const [during] = (await loadNowView(h.checkout, { work: undefined })).blocks
  expect(during).toMatchObject({ headline: "Checking the role sandbox", state: "working" })
  await passProbe(h, 0)
  await expect(h.api.wait({ [SESSION_ID_FIELD]: sessionId })).rejects.toThrow("start probe")
  const [after] = (await loadNowView(h.checkout, { work: undefined })).blocks
  expect(after).toMatchObject({ headline: "Role probe failed", state: "needs you" })
  expect(after?.sentence).toContain("refused nothing")
})
