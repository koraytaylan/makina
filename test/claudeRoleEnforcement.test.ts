import { describe, expect, test } from "bun:test"
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { hookResponse, MAX_RULES_FILE_KIBIBYTES } from "../src/claude/roleHook.ts"
import { sandboxAvailable } from "../src/roleConfinement.ts"
import {
  ask,
  DEVELOPER_RULES,
  FILE_PATH,
  fixture,
  INPUT_REFUSAL,
  RULES_ENV_REFUSAL,
  stdin,
  TOOL_INPUT,
  TOOL_NAME,
  verdictOf,
} from "./claudeRoleHarness.ts"
import { sh } from "./execution.ts"

const KIBIBYTE = 1024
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
    malformed.map(async (input) => verdictOf(await hookResponse(input, f.rulesPath)).reason),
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
  const tree = dirname(f.stateDir)
  const verdict = await ask(f, "Grep", { pattern: "bridge", path: tree })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: ${tree} contains role state and is not searchable from this role`,
  })
})

test("an unset or relative rules environment variable is denied", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const input = stdin("Read", READ_SOURCE, f.checkout)
  expect(verdictOf(await hookResponse(input, undefined)).reason).toBe(RULES_ENV_REFUSAL)
  expect(verdictOf(await hookResponse(input, "rules.json")).reason).toBe(RULES_ENV_REFUSAL)
})

test("a missing or symbolically linked rules file is denied, never allowed or followed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const input = stdin("Read", READ_SOURCE, f.checkout)
  const missing = verdictOf(await hookResponse(input, join(f.stateDir, "absent.json")))
  expect(missing.decision).toBe("deny")
  expect(String(missing.reason)).toContain("ENOENT")
  const link = join(f.stateDir, "linked.json")
  await symlink(f.rulesPath, link)
  const linked = verdictOf(await hookResponse(input, link))
  expect(linked.decision).toBe("deny")
  expect(String(linked.reason)).toContain("ELOOP")
})

test("a rules file that is not a regular file is refused before it is parsed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const directory = join(f.stateDir, "rules-dir")
  await mkdir(directory)
  const verdict = verdictOf(await hookResponse(stdin("Read", READ_SOURCE, f.checkout), directory))
  expect(verdict.reason).toBe(
    "refused: role enforcement failed: role rules file must be a regular file",
  )
})

test("an oversized rules file is refused before it is parsed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const oversized = join(f.stateDir, "oversized.json")
  const bytes = MAX_RULES_FILE_KIBIBYTES * KIBIBYTE
  await writeFile(oversized, " ".repeat(bytes + 1))
  const verdict = verdictOf(await hookResponse(stdin("Read", READ_SOURCE, f.checkout), oversized))
  expect(verdict.reason).toBe(
    `refused: role enforcement failed: role rules file exceeds ${bytes} bytes`,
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
  const verdict = verdictOf(await hookResponse(stdin("Read", READ_SOURCE, f.checkout), tampered))
  expect(verdict.reason).toBe(
    "refused: role enforcement failed: role rules file must hold exactly rules, confinement and protectedPaths",
  )
  expect(await readFile(tampered, "utf8")).toBe(body)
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
