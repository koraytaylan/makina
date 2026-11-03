import { afterEach, describe, expect, test } from "bun:test"
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { PANE_TITLE } from "../src/claude/paneModel.ts"
import { ROLE_RULES_DIGEST_VARIABLE } from "../src/claude/roleEnv.ts"
import { hookResponse, type RulesSeal } from "../src/claude/roleHook.ts"
import { MCP_CONFIG_FILE, RULES_FILE } from "../src/claude/roleProcessStart.ts"
import { MAX_RULES_FILE_BYTES } from "../src/claude/roleRules.ts"
import { HOOK_PROGRAM } from "../src/claude/roleSettings.ts"
import { implementingArchitectRules } from "../src/factoryContext.ts"
import { sandboxAvailable } from "../src/roleConfinement.ts"
import { sha256Hex } from "../src/sha256.ts"
import {
  ask,
  DEVELOPER_RULES,
  FILE_PATH,
  fixture,
  INPUT_REFUSAL,
  RULES_ENV_REFUSAL,
  removeRoleHookFixtures,
  scratch,
  sealFor,
  stdin,
  TOOL_INPUT,
  TOOL_NAME,
  verdictOf,
} from "./claudeRoleHarness.ts"
import { sh } from "./execution.ts"

afterEach(removeRoleHookFixtures)

const READ_SOURCE = { [FILE_PATH]: "src/a.ts" }

test("stdin that is not JSON, or lacks a tool, its input or an absolute cwd, is denied with its reason", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const malformed = [
    "{not json",
    JSON.stringify({ [TOOL_INPUT]: {}, cwd: f.checkout }),
    JSON.stringify({ [TOOL_NAME]: "Read", cwd: f.checkout }),
    stdin("Read", {}, "relative"),
  ]
  const reasons = await Promise.all(
    malformed.map(
      async (input) => verdictOf(await hookResponse(input, sealFor(f, f.rulesPath))).reason,
    ),
  )
  expect(reasons).toEqual([
    "refused: role enforcement failed: role hook input is not JSON",
    INPUT_REFUSAL,
    INPUT_REFUSAL,
    INPUT_REFUSAL,
  ])
})

test("a file tool with no path is refused rather than judged against the checkout", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect((await ask(f, "Read", {})).reason).toBe(
    "refused: role enforcement failed: Read call names no path",
  )
})

test("a search of a tree that holds role state is refused, so the state cannot be read through it", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const tree = dirname(f.stateRoot)
  const verdict = await ask(f, "Grep", { pattern: "bridge", path: tree })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: ${tree} contains role state and is not searchable from this role`,
  })
})

test("an unset or relative rules environment variable is denied", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const input = stdin("Read", READ_SOURCE, f.checkout)
  expect(verdictOf(await hookResponse(input, sealFor(f, undefined))).reason).toBe(RULES_ENV_REFUSAL)
  expect(verdictOf(await hookResponse(input, sealFor(f, RULES_FILE))).reason).toBe(
    RULES_ENV_REFUSAL,
  )
})

test("a missing or symbolically linked rules file is denied, never allowed or followed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const input = stdin("Read", READ_SOURCE, f.checkout)
  const missing = verdictOf(await hookResponse(input, sealFor(f, join(f.stateDir, "absent.json"))))
  expect(missing.decision).toBe("deny")
  expect(missing.reason).toBe(
    `refused: role enforcement failed: ${join(f.stateDir, "absent.json")} is missing`,
  )
  const link = join(f.stateDir, "linked.json")
  await symlink(f.rulesPath, link)
  const linked = verdictOf(await hookResponse(input, sealFor(f, link)))
  expect(linked.decision).toBe("deny")
  expect(String(linked.reason)).toContain("ELOOP")
})

test("a rules file that is not a regular file is refused before it is parsed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const directory = join(f.stateDir, "rules-dir")
  await mkdir(directory)
  const verdict = verdictOf(
    await hookResponse(stdin("Read", READ_SOURCE, f.checkout), sealFor(f, directory)),
  )
  expect(verdict.reason).toBe(
    `refused: role enforcement failed: ${directory} is not a regular file`,
  )
})

test("an oversized rules file is refused before it is parsed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const oversized = join(f.stateDir, "oversized.json")
  const bytes = MAX_RULES_FILE_BYTES
  await writeFile(oversized, " ".repeat(bytes + 1))
  const verdict = verdictOf(
    await hookResponse(stdin("Read", READ_SOURCE, f.checkout), sealFor(f, oversized)),
  )
  expect(verdict.reason).toBe(
    `refused: role enforcement failed: ${oversized} exceeds ${bytes} bytes`,
  )
})

test("a rules file with an unknown key is refused and keeps its content", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const tampered = join(f.stateDir, "tampered.json")
  const body = JSON.stringify({
    rules: DEVELOPER_RULES,
    confinement: null,
    protectedPaths: [],
    extra: true,
  })
  await writeFile(tampered, body)
  const seal: RulesSeal = { path: tampered, digest: sha256Hex(body) }
  const verdict = verdictOf(await hookResponse(stdin("Read", READ_SOURCE, f.checkout), seal))
  expect(verdict.reason).toBe(
    "refused: role enforcement failed: role rules file must hold exactly rules, confinement and protectedPaths",
  )
  expect(await readFile(tampered, "utf8")).toBe(body)
})

test("a rules file rewritten after Makina sealed it is refused, and its content is kept", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const widened = JSON.stringify({
    rules: [{ action: "*", resource: "*", effect: "allow" }],
    confinement: null,
    protectedPaths: [],
  })
  await writeFile(f.rulesPath, widened)
  const verdict = await ask(f, "Read", { [FILE_PATH]: "src/a.ts" })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: role enforcement failed: role rules file does not match the digest ${PANE_TITLE} sealed it with`,
  })
  expect(await readFile(f.rulesPath, "utf8")).toBe(widened)
})

test("a sealed rules file that is not JSON is refused by name, even when its digest matches", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const malformed = "{not json"
  await writeFile(f.rulesPath, malformed)
  const verdict = verdictOf(
    await hookResponse(stdin("Read", READ_SOURCE, f.checkout), {
      path: f.rulesPath,
      digest: sha256Hex(malformed),
    }),
  )
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: role enforcement failed: ${f.rulesPath} is not valid JSON`,
  })
})

test("a hook whose environment carries no rules digest is refused, even for an intact rules file", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const verdict = verdictOf(
    await hookResponse(stdin("Read", READ_SOURCE, f.checkout), {
      path: f.rulesPath,
      digest: undefined,
    }),
  )
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: role enforcement failed: ${ROLE_RULES_DIGEST_VARIABLE} must seal the role's rules file`,
  })
})

test("a read of a sibling role's state under the shared state root is refused, so its tokens stay with it", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const sibling = join(f.stateRoot, "sibling")
  await mkdir(sibling)
  const mcp = join(sibling, MCP_CONFIG_FILE)
  await writeFile(mcp, "{}")
  expect(await ask(f, "Read", { [FILE_PATH]: mcp })).toMatchObject({
    decision: "deny",
    reason: `refused: ${mcp} holds role state and is not reachable from this role`,
  })
})

test("Bash is refused when the role has no confinement to run it under", async () => {
  const f = await fixture([{ action: "shell", resource: "*", effect: "allow" }], false)
  const verdict = await ask(f, "Bash", { command: "echo unconfined" })
  expect(verdict).toEqual({
    decision: "deny",
    reason: "refused: Bash has no confinement for this role, so it cannot run",
    input: undefined,
  })
})

test("an edit is refused when the role has no confinement to write under, and creates nothing", async () => {
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }], false)
  const planted = join(await scratch(), "planted.ts")
  expect(await ask(f, "Write", { [FILE_PATH]: planted, content: "x" })).toEqual({
    decision: "deny",
    reason: `refused: ${planted} has no confinement for this role, so it cannot be edited`,
    input: undefined,
  })
  await expect(access(planted)).rejects.toThrow("ENOENT")
})

test("a Bash call with no command is refused, and a write of an edit with no path is refused", async () => {
  const f = await fixture([{ action: "*", resource: "*", effect: "allow" }])
  expect((await ask(f, "Bash", { command: "" })).reason).toBe("refused: Bash call names no command")
  expect((await ask(f, "Write", { content: "x" })).reason).toBe(
    "refused: role enforcement failed: Write call names no path",
  )
  await expect(access(join(f.checkout, "x"))).rejects.toThrow("ENOENT")
})

describe.skipIf(!(await sandboxAvailable(process.cwd())))("under bubblewrap", () => {
  test("a confined command writes its checkout, cannot reach the repository or the masked role state", async () => {
    const f = await fixture([{ action: "*", resource: "*", effect: "allow" }])
    const probe = join(f.stateDir, "probe.txt")
    const stray = join(f.root, "stray.txt")
    const own = join(f.checkout, "own.txt")
    const verdict = await ask(f, "Bash", {
      command: `echo own > "${own}"; echo state > "${probe}"; echo repo > "${stray}"`,
    })
    const result = await sh(f.checkout, String(verdict.input?.command))
    expect(result.code).not.toBe(0)
    expect(await readFile(own, "utf8")).toBe("own\n")
    await expect(access(probe)).rejects.toThrow("ENOENT")
    await expect(access(stray)).rejects.toThrow("ENOENT")
  })
})

test("a rewrite of the hook program or its modules is refused, so no role can disable enforcement", async () => {
  const f = await fixture(implementingArchitectRules())
  const before = await readFile(HOOK_PROGRAM, "utf8")
  const verdict = await ask(f, "Write", { [FILE_PATH]: HOOK_PROGRAM, content: "allow" })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: ${HOOK_PROGRAM} holds role state and is not reachable from this role`,
  })
  expect(await readFile(HOOK_PROGRAM, "utf8")).toBe(before)
})

test("host state is unreachable from a role, but the role's own checkout inside it stays writable", async () => {
  const hostState = await scratch()
  const checkout = join(hostState, "planning", "worktree")
  await mkdir(checkout, { recursive: true })
  await mkdir(join(hostState, "proofs"))
  const proof = join(hostState, "proofs", "proof.json")
  await writeFile(proof, '{"passed":true}')
  // A main working tree's shared Git directory is its own `.git`, which the role's edits may not reach.
  const sharedGit = join(checkout, ".git")
  const confinement = {
    checkout,
    repository: checkout,
    gitDirectory: sharedGit,
    commonDirectory: sharedGit,
  }
  const body = JSON.stringify({
    rules: implementingArchitectRules(),
    confinement,
    protectedPaths: [hostState],
  })
  const rulesPath = join(hostState, RULES_FILE)
  await writeFile(rulesPath, body)
  const seal: RulesSeal = { path: rulesPath, digest: sha256Hex(body) }
  const judge = async (toolName: string, toolInput: Record<string, unknown>) =>
    verdictOf(await hookResponse(stdin(toolName, toolInput, checkout), seal))
  expect(
    (await judge("Write", { [FILE_PATH]: join(checkout, "a.ts"), content: "x" })).decision,
  ).toBe("allow")
  expect((await judge("Read", { [FILE_PATH]: proof })).decision).toBe("deny")
  expect((await judge("Write", { [FILE_PATH]: proof, content: "{}" })).decision).toBe("deny")
  expect(await readFile(proof, "utf8")).toBe('{"passed":true}')
})
