import { afterEach, expect, test } from "bun:test"
import { access, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { mcpToolName } from "../src/claude/mcpToolNames.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "../src/claude/roleEnv.ts"
import { RUN_IN_BACKGROUND } from "../src/claude/roleHook.ts"
import { parseRoleRulesFile, rulesFileDigest } from "../src/claude/roleRules.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { implementingArchitectRules } from "../src/factoryContext.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { MAKINA_MCP_SERVER } from "../src/permissions.ts"
import { CHECKOUT_ONLY_RULE } from "../src/roleConfinement.ts"
import type { PermissionRule } from "../src/types.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
import {
  ask,
  DEVELOPER_RULES,
  FILE_PATH,
  type Fixture,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
  roleSpec,
  stdin,
  TOKEN,
} from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

const PATH = "PATH"
const NOTEBOOK_PATH = "notebook_path"
const NEW_SOURCE = "new_source"

test("a write to a file the rules name is allowed, and the hook writes nothing itself", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect((await ask(f, "Write", { [FILE_PATH]: "src/a.ts", content: "x" })).decision).toBe("allow")
  await expect(access(join(f.checkout, "src", "a.ts"))).rejects.toThrow("ENOENT")
})

test("a write outside the rules' touches is denied by the rules and creates nothing", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const verdict = await ask(f, "Write", { [FILE_PATH]: "src/other.ts", content: "x" })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: "refused: Write on src/other.ts is not allowed for this role",
  })
  await expect(access(join(f.checkout, "src", "other.ts"))).rejects.toThrow("ENOENT")
})

test("a write into the main working tree is refused by confinement and creates nothing", async () => {
  const f = await fixture(implementingArchitectRules())
  const stray = join(f.root, "stray.txt")
  const verdict = await ask(f, "Write", { [FILE_PATH]: stray, content: "x" })
  expect(verdict.decision).toBe("deny")
  expect(String(verdict.reason)).toContain(
    `refused: ${stray} is outside your checkout ${f.confinement.checkout}`,
  )
  await expect(access(stray)).rejects.toThrow("ENOENT")
})

test("a write through a link out of the checkout is refused where the link leads", async () => {
  const f = await fixture(implementingArchitectRules())
  await symlink(f.root, join(f.checkout, "escape"))
  const verdict = await ask(f, "Write", { [FILE_PATH]: "escape/stray.txt", content: "x" })
  expect(String(verdict.reason)).toContain("is outside your checkout")
  await expect(access(join(f.root, "stray.txt"))).rejects.toThrow("ENOENT")
})

test("a write to role state is refused and the state keeps its content", async () => {
  const f = await fixture(implementingArchitectRules())
  const before = await readFile(f.rulesPath, "utf8")
  const verdict = await ask(f, "Write", { [FILE_PATH]: f.rulesPath, content: '{"rules":[]}' })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: ${f.rulesPath} holds role state and is not reachable from this role`,
  })
  expect(await readFile(f.rulesPath, "utf8")).toBe(before)
})

test("a read of role state is refused, so the bridge credential stays with its role", async () => {
  const f = await fixture(implementingArchitectRules())
  const verdict = await ask(f, "Read", { [FILE_PATH]: f.rulesPath })
  expect(verdict.reason).toBe(
    `refused: ${f.rulesPath} holds role state and is not reachable from this role`,
  )
})

/** The fixture's rules with `extra` also protected, rewritten and re-sealed as the engine seals them. */
async function protectAlso(f: Fixture, extra: string): Promise<Fixture> {
  const rulesFile = parseRoleRulesFile(
    roleFlags(roleSpec(f, implementingArchitectRules())).rulesFile,
  )
  const widened = { ...rulesFile, protectedPaths: [...rulesFile.protectedPaths, extra] }
  await writeFile(f.rulesPath, JSON.stringify(widened))
  return { ...f, digest: rulesFileDigest(widened) }
}

test("a read of protected state nested inside the role's checkout is refused as outside it is", async () => {
  const base = await fixture(implementingArchitectRules())
  const credential = join(base.checkout, "bridge-credential.json")
  await writeFile(credential, TOKEN)
  const f = await protectAlso(base, credential)
  expect(await ask(f, "Read", { [FILE_PATH]: credential })).toMatchObject({
    decision: "deny",
    reason: `refused: ${credential} holds role state and is not reachable from this role`,
  })
  expect(await ask(f, "Read", { [FILE_PATH]: f.rulesPath })).toMatchObject({
    decision: "deny",
    reason: `refused: ${f.rulesPath} holds role state and is not reachable from this role`,
  })
  expect(await readFile(credential, "utf8")).toBe(TOKEN)
  expect((await ask(f, "Read", { [FILE_PATH]: join(f.checkout, "README.md") })).decision).toBe(
    "allow",
  )
})

test("a Glob whose pattern names role state outside the checkout is refused, and the state keeps its content", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const before = await readFile(f.rulesPath, "utf8")
  const verdict = await ask(f, "Glob", { pattern: `${f.stateRoot}/**/*.json` })
  expect(verdict).toMatchObject({
    decision: "deny",
    reason: `refused: ${f.stateRoot} holds role state and is not reachable from this role`,
  })
  expect(await readFile(f.rulesPath, "utf8")).toBe(before)
  expect((await ask(f, "Glob", { pattern: "src/*.ts" })).decision).toBe("allow")
})

test("a Glob whose pattern climbs out of the searched checkout is refused by name", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect(await ask(f, "Glob", { pattern: "../../**" })).toMatchObject({
    decision: "deny",
    reason: `refused: Glob pattern ../../** escapes the searched path ${f.checkout}`,
  })
})

test("an edit of a plan record is refused by its own rule while other files stay writable", async () => {
  const planRules: PermissionRule[] = [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "edit", resource: "docs/plans/0001-x/**", effect: "deny" },
    { action: "edit", resource: "**/docs/plans/0001-x/**", effect: "deny" },
  ]
  const f = await fixture(planRules)
  const edit = { [OLD_STRING]: "a", [NEW_STRING]: "b" }
  const denied = await ask(f, "Edit", { [FILE_PATH]: "docs/plans/0001-x/PLAN.md", ...edit })
  expect(denied.reason).toBe(
    "refused: Edit on docs/plans/0001-x/PLAN.md is not allowed for this role",
  )
  expect((await ask(f, "Edit", { [FILE_PATH]: "src/ok.ts", ...edit })).decision).toBe("allow")
})

test("a read-only architect's Bash is rewritten to run confined, role state masked, in foreground", async () => {
  const f = await fixture(readOnlyArchitectRules())
  const verdict = await ask(f, "Bash", { command: "make check", description: "check" })
  expect(verdict.decision).toBe("allow")
  expect(verdict.input).toMatchObject({ description: "check", [RUN_IN_BACKGROUND]: false })
  const command = String(verdict.input?.command)
  expect(command.startsWith("exec bwrap --dev-bind / / ")).toBe(true)
  expect(command).toContain(`'--tmpfs' '${f.stateRoot}'`)
  expect(command).toContain("-c 'make check'")
})

test("Bash is refused for a role whose rules deny it, without any rewrite", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect(await ask(f, "Bash", { command: "rm -rf ." })).toEqual({
    decision: "deny",
    reason: "refused: Bash is not allowed for this role",
    input: undefined,
  })
})

test("a tool outside the catalogue is refused by name, and ToolSearch is always allowed", async () => {
  const f = await fixture(readOnlyArchitectRules())
  expect((await ask(f, "SendMessage", { to: "makina-host", message: "hi" })).reason).toBe(
    "refused: SendMessage is not a tool of this role",
  )
  const empty = await fixture([])
  expect((await ask(empty, "ToolSearch", { query: "select:Read" })).decision).toBe("allow")
})

test("a bridge tool is allowed only where the rules allow it", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect((await ask(f, mcpToolName(MAKINA_MCP_SERVER, "verify"), { check: "unit" })).decision).toBe(
    "allow",
  )
  expect((await ask(f, mcpToolName(MAKINA_MCP_SERVER, "task"), { task: "x" })).reason).toBe(
    `refused: ${mcpToolName(MAKINA_MCP_SERVER, "task")} is not allowed for this role`,
  )
})

/** Runs the settings command of the role's flags in the checkout on one stdin payload, as Claude Code runs a hook. */
async function runSettingsCommand(
  f: Fixture,
  input: string,
): Promise<{ readonly code: number; readonly stdout: string }> {
  const { settings } = roleFlags(roleSpec(f, DEVELOPER_RULES))
  const { hooks } = settings as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
  }
  const child = Bun.spawn(["/bin/bash", "-c", hooks.PreToolUse[0].hooks[0].command], {
    cwd: f.checkout,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      [PATH]: Bun.env[PATH] ?? "/usr/bin:/bin",
      [ROLE_RULES_VARIABLE]: f.rulesPath,
      [ROLE_RULES_DIGEST_VARIABLE]: f.digest,
    },
  })
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { code, stdout }
}

test("the settings command from the role flags answers a denial on stdout", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const input = stdin("Write", { [FILE_PATH]: "src/other.ts", content: "x" }, f.checkout)
  const { code, stdout } = await runSettingsCommand(f, input)
  expect(code).toBe(0)
  expect(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason).toBe(
    "refused: Write on src/other.ts is not allowed for this role",
  )
  expect(await unlessMissing(readFile(join(f.checkout, "src", "other.ts"), "utf8"), "absent")).toBe(
    "absent",
  )
})

test("the settings command judges from the plugin code root, so a checkout's bunfig.toml preload and .env never run", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const marker = join(f.stateRoot, "preload-ran")
  await writeFile(
    join(f.checkout, "preload.ts"),
    `await Bun.write(${JSON.stringify(marker)}, "ran")\n`,
  )
  await writeFile(join(f.checkout, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
  await writeFile(join(f.checkout, ".env"), "MAKINA_PROBE=leaked\n")
  const input = stdin("Write", { [FILE_PATH]: "src/other.ts", content: "x" }, f.checkout)
  const { code, stdout } = await runSettingsCommand(f, input)
  expect(code).toBe(0)
  expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe("deny")
  expect(await unlessMissing(readFile(marker, "utf8"), "absent")).toBe("absent")
})

test("a Grep naming a checkout file and role state as two paths is refused by name, and the state keeps its content", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const before = await readFile(f.rulesPath, "utf8")
  expect(await ask(f, "Grep", { [FILE_PATH]: "src/a.ts", path: f.stateDir, pattern: "x" })).toEqual(
    {
      decision: "deny",
      reason: `refused: Grep names two paths and ${f.stateDir} is outside this role's checkout`,
    },
  )
  expect(await readFile(f.rulesPath, "utf8")).toBe(before)
})

test("a Glob naming a checkout path and role state as two paths is refused by name, and the state keeps its content", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const before = await readFile(f.rulesPath, "utf8")
  expect(await ask(f, "Glob", { [FILE_PATH]: f.checkout, path: f.stateDir, pattern: "*" })).toEqual(
    {
      decision: "deny",
      reason: `refused: Glob names two paths and ${f.stateDir} is outside this role's checkout`,
    },
  )
  expect(await readFile(f.rulesPath, "utf8")).toBe(before)
})

test("a NotebookEdit naming a checkout file and a notebook outside the checkout is refused by name and writes nothing", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const notebook = join(f.root, "other.ipynb")
  expect(
    await ask(f, "NotebookEdit", {
      [FILE_PATH]: "src/a.ts",
      [NOTEBOOK_PATH]: notebook,
      [NEW_SOURCE]: "x",
    }),
  ).toEqual({
    decision: "deny",
    reason: `refused: NotebookEdit names two paths and ${notebook} is outside this role's checkout`,
  })
  await expect(access(notebook)).rejects.toThrow("ENOENT")
})

test("a search naming two paths that both lie inside the checkout is judged on each and allowed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect(
    await ask(f, "Grep", { [FILE_PATH]: "src/a.ts", path: "src", pattern: "x" }),
  ).toMatchObject({ decision: "allow" })
})

/** A read-only reviewer confined to its checkout, as integration reviewers are. */
const CHECKOUT_ONLY_REVIEWER: PermissionRule[] = [...readOnlyArchitectRules(), CHECKOUT_ONLY_RULE]

test("a checkout-only role's file tools reach nothing outside its checkout, the main working tree included", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const outside = join(f.root, "README.md")
  const refused = await ask(f, "Read", { [FILE_PATH]: outside })
  expect(refused.reason).toBe(
    `refused: ${outside} is outside your checkout ${f.confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`,
  )
  expect((await ask(f, "Grep", { pattern: "x", path: "/etc" })).decision).toBe("deny")
  expect((await ask(f, "Glob", { pattern: "../**" })).decision).toBe("deny")
  expect((await ask(f, "Read", { [FILE_PATH]: "README.md" })).decision).toBe("allow")
  // Without the rule the same reviewer still reads the main working tree.
  const open = await fixture(readOnlyArchitectRules())
  expect((await ask(open, "Read", { [FILE_PATH]: join(open.root, "README.md") })).decision).toBe(
    "allow",
  )
})

test("a checkout-only role's Bash hides the home and private roots, then binds back only its own trees", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const verdict = await ask(f, "Bash", { command: "git status" })
  expect(verdict.decision).toBe("allow")
  const command = String(verdict.input?.command)
  expect(command.startsWith("exec bwrap --dev-bind / / '--unshare-pid' '--proc' '/proc' ")).toBe(
    true,
  )
  expect(command).toContain(`'--tmpfs' '/home'`)
  expect(command).toContain(`'--bind' '${f.confinement.checkout}' '${f.confinement.checkout}'`)
  expect(command).not.toContain(`'--ro-bind' '${f.confinement.repository}'`)
})
