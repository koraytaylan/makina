import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { SEATBELT } from "@makina/core/test/sandboxMechanism.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { SANDBOX_REQUIRED_MESSAGE } from "../src/roleSandboxStart.ts"
import {
  type AgentHarness,
  agentHarness,
  agentRole,
  spawnedAgent,
} from "./claudeRoleAgentHarness.ts"
import { removeRoleHookFixtures, withoutBubblewrap } from "./claudeRoleHarness.ts"
import { failureTextOf } from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-role-agent-gate-")
const harnesses: AgentHarness[] = []

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.agents.close()
    h.unbind()
  }
  await removeRoleHookFixtures()
})

async function gatedHarness() {
  const h = await agentHarness(scratch, { realStartGates: true })
  harnesses.push(h)
  return h
}

// Removing bubblewrap from the PATH names no host without Seatbelt; claudeRoleSeatbeltStart.test.ts proves the
// start gate's refusal on macOS, inside a real outer sandbox.
describe.skipIf(SEATBELT)("on a host whose sandbox is bubblewrap", () => {
  test("without bubblewrap a role agent does not start: the refusal is plain, no state is written and no agent runs", async () => {
    const h = await gatedHarness()
    const sessionId = await agentRole(h)
    const failure = await withoutBubblewrap(() =>
      failureTextOf(h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })),
    )
    expect(failure).toBe(`refused: ${SANDBOX_REQUIRED_MESSAGE}`)
    expect(h.mod.requestsOf("role.spawn")).toEqual([])
    for (const name of [RULES_FILE, ROLE_RECORD_FILE]) {
      expect(existsSync(join(h.stateRoot, sessionId, name))).toBe(false)
    }
  })
})

describe.skipIf(!(await sandboxAvailable(process.cwd())))("under bubblewrap", () => {
  test("a role agent passes its real start gates and spawns", async () => {
    const h = await gatedHarness()
    const tmp = join(await scratch(), "build", "tmp")
    const sessionId = await agentRole(h, undefined, undefined, tmp)
    await h.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
    expect((await spawnedAgent(h)).prompts).toEqual(["go"])
  })
})
