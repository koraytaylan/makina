import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  AGENT_BINDING_WAIT_MS,
  type AgentBindings,
  markRoleStopped,
  roleStateRoot,
  writeAgentBinding,
} from "../src/roleAgentBinding.ts"
import { hookResponse } from "../src/roleHook.ts"
import { engineOwner } from "../src/roleProcessRegistry.ts"
import { RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { rulesFileDigest } from "../src/roleRules.ts"
import { HOOK_TIMEOUT_SECONDS, roleFlags } from "../src/roleSettings.ts"
import { makeOwnedStateDirectory, OWNER_RECORD_FILE } from "../src/roleStateOwner.ts"
import {
  FILE_PATH,
  type Fixture,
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
const PAST_MTIME_OFFSET_MS = 60_000
const MILLISECONDS_PER_SECOND = 1000
const NESTED_AGENT_ID = "ab5f937f291981f15"
const AGENT_FIELD = "agent_id"
const SESSION_FIELD = "session_id"
/** No seal: a role agent's hook has no role variables in its environment. */
const NO_SEAL = { path: undefined, digest: undefined }
/** A hook that finds no binding gives up at once in these tests, past the wait's own suite below. */
const NO_WAIT_MS = 0
/** A wait far past the moment the late binding below is written. */
const LATE_BINDING_WAIT_MS = 2000
const LATE_BINDING_DELAY_MS = 150
/** A process id no running process holds: above Linux's largest. */
const DEAD_PID = 4_194_305

/** A role whose state directory is `<state root>/<role id>`, owned by this live process, as the engine makes it. */
async function boundRole(): Promise<{ f: Fixture; bindings: AgentBindings; rulesDigest: string }> {
  const base = await fixture(implementingArchitectRules())
  const stateDir = join(base.stateRoot, ROLE_ID)
  await makeOwnedStateDirectory(stateDir)
  const f = { ...base, stateDir, rulesPath: join(stateDir, RULES_FILE) }
  const { rulesFile } = roleFlags(roleSpec(f, implementingArchitectRules()))
  await writeFile(f.rulesPath, JSON.stringify(rulesFile))
  const rulesDigest = rulesFileDigest(rulesFile)
  const bindings: AgentBindings = { root: f.stateRoot, waitMs: NO_WAIT_MS }
  await writeAgentBinding(f.stateRoot, AGENT_ID, { roleId: ROLE_ID, rulesDigest })
  return { f, bindings, rulesDigest }
}

/** Claude Code's stdin for one tool call of an agent. */
function agentCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
  agent = AGENT_ID,
) {
  return JSON.stringify({
    [TOOL_NAME]: toolName,
    [TOOL_INPUT]: toolInput,
    cwd,
    [AGENT_FIELD]: agent,
    [SESSION_FIELD]: "ff7ee02d",
  })
}

const readReadme = { [FILE_PATH]: "README.md" }

/** The verdict the hook gives one call, as a role agent's hook process does: with no seal. */
async function agentVerdict(bindings: AgentBindings, call: string) {
  return verdictOf(await hookResponse(call, NO_SEAL, bindings))
}

test("a bound agent's call is judged by its role's rules, with no role variables anywhere", async () => {
  const { f, bindings } = await boundRole()
  const allowed = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(allowed.decision).toBe("allow")
  const outside = { [FILE_PATH]: join(f.root, "README.md"), content: "x" }
  const refused = await agentVerdict(bindings, agentCall("Write", outside, f.checkout))
  expect(String(refused.reason)).toContain("is outside your checkout")
})

test("a role survives /clear: a new session id on the same agent keeps its binding", async () => {
  const { f, bindings } = await boundRole()
  const cleared = JSON.stringify({
    [TOOL_NAME]: "Read",
    [TOOL_INPUT]: readReadme,
    cwd: f.checkout,
    [AGENT_FIELD]: AGENT_ID,
    [SESSION_FIELD]: "74ccba5e",
  })
  expect(verdictOf(await hookResponse(cleared, NO_SEAL, bindings)).decision).toBe("allow")
})

test("a nested agent has its own id and no binding, so its tools are denied", async () => {
  const { f, bindings } = await boundRole()
  const verdict = await agentVerdict(
    bindings,
    agentCall("Read", readReadme, f.checkout, NESTED_AGENT_ID),
  )
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: role enforcement failed: agent ${NESTED_AGENT_ID} is bound to no role, so its tools are refused`,
  })
})

test("a binding that lands within the wait lets the call through, so the spawn race opens no hole and fails no role", async () => {
  const { f, bindings, rulesDigest } = await boundRole()
  await rm(join(f.stateRoot, "by-agent"), { recursive: true })
  const pending = hookResponse(agentCall("Read", readReadme, f.checkout, AGENT_ID), NO_SEAL, {
    ...bindings,
    waitMs: LATE_BINDING_WAIT_MS,
  })
  await Bun.sleep(LATE_BINDING_DELAY_MS)
  await writeAgentBinding(f.stateRoot, AGENT_ID, { roleId: ROLE_ID, rulesDigest })
  expect(verdictOf(await within(pending, "a late binding")).decision).toBe("allow")
})

test("a call with neither a seal nor an agent id is refused before anything is read", async () => {
  const { f, bindings } = await boundRole()
  const verdict = verdictOf(
    await hookResponse(
      JSON.stringify({ [TOOL_NAME]: "Read", [TOOL_INPUT]: readReadme, cwd: f.checkout }),
      NO_SEAL,
      bindings,
    ),
  )
  expect(verdict.decision).toBe("deny")
})

test("rules rewritten after the binding sealed them are refused, and the file is kept", async () => {
  const { f, bindings } = await boundRole()
  const widened = JSON.stringify({
    rules: [{ action: "*", resource: "*", effect: "allow" }],
    confinement: f.confinement,
    protectedPaths: [],
    environment: {},
  })
  await writeFile(f.rulesPath, widened)
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(String(verdict.reason)).toContain("does not match the digest")
  expect(await Bun.file(f.rulesPath).text()).toBe(widened)
})

test("a stopped role's agent is refused every tool, and the stop changes no other state", async () => {
  const { f, bindings } = await boundRole()
  await markRoleStopped(f.stateDir)
  const before = await readdir(f.stateDir)
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: role enforcement failed: role ${ROLE_ID} was stopped, so its tools are refused`,
  })
  expect(await readdir(f.stateDir)).toEqual(before)
})

test("a role whose engine died is refused every tool", async () => {
  const { f, bindings } = await boundRole()
  const dead = { ...(await engineOwner()), pid: DEAD_PID }
  await writeFile(join(f.stateDir, OWNER_RECORD_FILE), JSON.stringify(dead))
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(verdict.reason).toBe(
    `refused: role enforcement failed: the engine of role ${ROLE_ID} is gone, so its tools are refused`,
  )
})

test("a role with no recorded engine is refused every tool", async () => {
  const { f, bindings } = await boundRole()
  await rm(join(f.stateDir, OWNER_RECORD_FILE))
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(String(verdict.reason)).toContain(`the engine of role ${ROLE_ID} is gone`)
})

test("an agent outside its checkout is refused, which proves the guard placed it; a directory inside is fine", async () => {
  const { f, bindings } = await boundRole()
  const absolute = { [FILE_PATH]: join(f.checkout, "README.md") }
  const verdict = await agentVerdict(bindings, agentCall("Read", absolute, f.root))
  expect(verdict.reason).toBe(
    `refused: this role agent runs in ${f.root}, outside its checkout ${f.confinement.checkout}, so its tools are refused`,
  )
  const inner = join(f.checkout, "src")
  await mkdir(inner)
  const nested = await agentVerdict(
    bindings,
    agentCall("Read", { [FILE_PATH]: "../README.md" }, inner),
  )
  expect(nested.decision).toBe("allow")
})

test("a role agent with no confinement is refused, since nothing proves where it runs", async () => {
  const { f, bindings, rulesDigest } = await boundRole()
  const { rulesFile } = roleFlags(roleSpec(f, implementingArchitectRules(), false))
  await writeFile(f.rulesPath, JSON.stringify(rulesFile))
  const digest = rulesFileDigest(rulesFile)
  expect(digest).not.toBe(rulesDigest)
  await writeAgentBinding(f.stateRoot, AGENT_ID, { roleId: ROLE_ID, rulesDigest: digest })
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(verdict.reason).toBe(
    "refused: this role agent has no recorded checkout, so its tools are refused",
  )
})

test("a malformed binding fails closed at once, whatever role it names", async () => {
  const { f, bindings } = await boundRole()
  const path = join(f.stateRoot, "by-agent", AGENT_ID)
  const malformed = [
    "not json",
    JSON.stringify({ roleId: ROLE_ID }),
    JSON.stringify({ roleId: ROLE_ID, rulesDigest: "d", extra: true }),
    JSON.stringify({ roleId: "../escape", rulesDigest: "d" }),
  ]
  const verdicts = await Promise.all(
    malformed.map(async (text, index) => {
      const agent = `${AGENT_ID}${index}`
      await writeFile(`${path}${index}`, text)
      return agentVerdict(bindings, agentCall("Read", readReadme, f.checkout, agent))
    }),
  )
  verdicts.forEach((verdict, index) => {
    expect(verdict.reason).toBe(
      `refused: role enforcement failed: the binding of agent ${AGENT_ID}${index} is malformed`,
    )
  })
})

test("an agent id that could leave the bindings directory is refused and writes no binding", async () => {
  const { f, bindings, rulesDigest } = await boundRole()
  const outside = "../evil"
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout, outside))
  expect(verdict.reason).toBe(
    "refused: role enforcement failed: role hook input names a malformed agent id",
  )
  await expect(
    writeAgentBinding(f.stateRoot, outside, { roleId: ROLE_ID, rulesDigest }),
  ).rejects.toThrow("names a malformed agent id")
  expect((await readdir(f.stateRoot)).toSorted(compareCodeUnits)).toEqual(
    ["by-agent", ROLE_ID, "role"].toSorted(compareCodeUnits),
  )
})

test("the role process's own seal judges a call, so an agent of that role keeps its rules", async () => {
  const f = await fixture(implementingArchitectRules())
  const verdict = verdictOf(
    await hookResponse(agentCall("Read", readReadme, f.checkout, NESTED_AGENT_ID), {
      path: f.rulesPath,
      digest: f.digest,
    }),
  )
  expect(verdict.decision).toBe("allow")
})

test("a seal naming a path without a digest stays refused, even for a bound agent", async () => {
  const { f, bindings } = await boundRole()
  const verdict = verdictOf(
    await hookResponse(
      agentCall("Read", readReadme, f.checkout, AGENT_ID),
      { path: f.rulesPath, digest: undefined },
      bindings,
    ),
  )
  expect(verdict.decision).toBe("deny")
})

test("a hook waits for its binding within its own timeout, so the wait ends in a refusal, not a crash", () => {
  expect(AGENT_BINDING_WAIT_MS).toBeLessThan(HOOK_TIMEOUT_SECONDS * MILLISECONDS_PER_SECOND)
})

test("the live state root is under the state home its environment names", async () => {
  const { root, home } = await withStateHome("makina-role-state-root-", (stateHome) =>
    Promise.resolve({ root: roleStateRoot(), home: stateHome }),
  )
  expect(root.startsWith(`${home}/`)).toBe(true)
})

test("a non-ToolSearch hook call advances rules.json mtime without adding files to stateDir", async () => {
  const { f, bindings } = await boundRole()
  const past = new Date(Date.now() - PAST_MTIME_OFFSET_MS)
  await utimes(f.rulesPath, past, past)
  const beforeEntries = await readdir(f.stateDir)
  const beforeMtime = (await stat(f.rulesPath)).mtimeMs
  const verdict = await agentVerdict(bindings, agentCall("Read", readReadme, f.checkout))
  expect(verdict.decision).toBe("allow")
  expect((await stat(f.rulesPath)).mtimeMs).toBeGreaterThan(beforeMtime)
  expect(await readdir(f.stateDir)).toEqual(beforeEntries)
})
