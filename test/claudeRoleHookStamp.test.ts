import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  type AgentBindings,
  readRoleCredential,
  writeAgentBinding,
  writeRoleCredential,
} from "../src/claude/roleAgentBinding.ts"
import { hookResponse } from "../src/claude/roleHook.ts"
import { RULES_FILE } from "../src/claude/roleProcessStateFiles.ts"
import { rulesFileDigest } from "../src/claude/roleRules.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { makeOwnedStateDirectory } from "../src/claude/roleStateOwner.ts"
import { MAKINA_ROLE_CREDENTIAL_KEY } from "../src/externalKeys.ts"
import { implementingArchitectRules } from "../src/factoryRoles.ts"
import { bareToolName, MAKINA_PERMISSIONS } from "../src/permissions.ts"
import {
  FILE_PATH,
  fixture,
  removeRoleHookFixtures,
  roleSpec,
  TOOL_INPUT,
  TOOL_NAME,
  verdictOf,
} from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

const ROLE_ID = "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10"
const AGENT_ID = "a0ca25f2c46c5fa89"
/** The name a role agent calls its verification tool by. */
const AGENT_VERIFY_TOOL = `mcp__plugin_makina_makina__${bareToolName(MAKINA_PERMISSIONS.verify)}`
const CREDENTIAL = "role-credential"
const NO_SEAL = { path: undefined, digest: undefined }
const AGENT_FIELD = "agent_id"

/** A role with a live owner and a bound agent, as the engine makes them. */
async function boundRole() {
  const base = await fixture(implementingArchitectRules())
  const stateDir = join(base.stateRoot, ROLE_ID)
  await makeOwnedStateDirectory(stateDir)
  const f = { ...base, stateDir, rulesPath: join(stateDir, RULES_FILE) }
  const { rulesFile } = roleFlags(roleSpec(f, implementingArchitectRules()))
  await writeFile(f.rulesPath, JSON.stringify(rulesFile))
  await writeAgentBinding(f.stateRoot, AGENT_ID, {
    roleId: ROLE_ID,
    rulesDigest: rulesFileDigest(rulesFile),
  })
  const bindings: AgentBindings = { root: f.stateRoot, waitMs: 0 }
  return { f, bindings }
}

/** The verdict on one tool call of the bound agent. */
async function agentVerdict(
  bindings: AgentBindings,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
) {
  const call = JSON.stringify({
    [TOOL_NAME]: toolName,
    [TOOL_INPUT]: toolInput,
    cwd,
    [AGENT_FIELD]: AGENT_ID,
  })
  return verdictOf(await hookResponse(call, NO_SEAL, bindings))
}

test("a role agent's engine call carries its role's credential, over anything the model put there", async () => {
  const { f, bindings } = await boundRole()
  await writeRoleCredential(f.stateDir, CREDENTIAL)
  const forged = { name: "tests", [MAKINA_ROLE_CREDENTIAL_KEY]: "forged-by-the-model" }
  const verdict = await agentVerdict(bindings, AGENT_VERIFY_TOOL, forged, f.checkout)
  expect(verdict.decision).toBe("allow")
  expect(verdict.input).toEqual({ name: "tests", [MAKINA_ROLE_CREDENTIAL_KEY]: CREDENTIAL })
})

test("a role with no recorded credential has its engine calls refused, since they would name no role", async () => {
  const { f, bindings } = await boundRole()
  const verdict = await agentVerdict(bindings, AGENT_VERIFY_TOOL, {}, f.checkout)
  expect(verdict.decision).toBe("deny")
  expect(String(verdict.reason)).toContain("role credential")
  await expect(readRoleCredential(f.stateDir)).rejects.toThrow("is missing")
})

test("no other call of a role agent is stamped", async () => {
  const { f, bindings } = await boundRole()
  await writeRoleCredential(f.stateDir, CREDENTIAL)
  const verdict = await agentVerdict(bindings, "Read", { [FILE_PATH]: "README.md" }, f.checkout)
  expect(verdict.decision).toBe("allow")
  expect(verdict.input).toBeUndefined()
})
