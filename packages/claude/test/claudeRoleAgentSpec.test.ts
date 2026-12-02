import { expect, test } from "bun:test"
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseRoleAgentRecord, ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { CLAUDE_CONFIG_DIR_KEY, HOME_KEY } from "@makina/core/externalKeys.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { PERMISSION_MODULUS, PRIVATE_FILE_MODE } from "@makina/core/fsPath.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import {
  HOOK_NO_VERDICT,
  MAX_USER_INSTRUCTIONS_BYTES,
  readUserInstructions,
  refusingHookCommand,
  roleAgentSpec,
  roleSystemPrompt,
  USER_INSTRUCTIONS_FILE,
  writeRoleAgentRecord,
  writeRoleAgentSpec,
} from "../src/roleAgentSpec.ts"
import { HOOK_EVENT, HOOK_FAILURE_BLOCKS, HOOK_TIMEOUT_SECONDS } from "../src/roleSettings.ts"
import { isRoleAgentSpec } from "../src/roleWire.ts"

const fixture = scratchDirectories("makina-role-agent-spec-")

/** A file's text. */
function readFileText(path: string): Promise<string> {
  return readFile(path, "utf8")
}

const PIN = { model: "sonnet", effort: "medium" } as const
const LAWS = "The user's own laws."
/** A type's name: its prefix and eight hex digits of its content's digest. */
const TYPE_NAME = /^r-[0-9a-f]{8}$/u
/** The exit status Claude Code reads as a refusal from a spec hook. */
const REFUSED = 2

test("one role's type is named by its content, the same content the same name", () => {
  const first = roleAgentSpec(readOnlyArchitectRules(), PIN, LAWS)
  expect(first.name).toMatch(TYPE_NAME)
  expect(roleAgentSpec(readOnlyArchitectRules(), PIN, LAWS).name).toBe(first.name)
  const others = [
    roleAgentSpec(implementingArchitectRules(), PIN, LAWS),
    roleAgentSpec(readOnlyArchitectRules(), { ...PIN, model: "opus" }, LAWS),
    roleAgentSpec(readOnlyArchitectRules(), { ...PIN, effort: "high" }, LAWS),
    roleAgentSpec(readOnlyArchitectRules(), PIN, undefined),
  ]
  expect(new Set(others.map((spec) => spec.name)).size).toBe(others.length)
  expect(others.map((spec) => spec.name)).not.toContain(first.name)
})

test("a type names its tools, its pin and every fence, and sets nothing a role must not have", () => {
  const spec = roleAgentSpec(readOnlyArchitectRules(), PIN, undefined)
  expect(isRoleAgentSpec(spec)).toBe(true)
  expect(spec.tools.length).toBeGreaterThan(0)
  expect(spec).toMatchObject({
    model: PIN.model,
    effort: PIN.effort,
    permissionMode: "dontAsk",
    omitClaudeMd: true,
  })
  expect(Object.keys(spec)).not.toEqual(
    expect.arrayContaining(["memory", "skills", "isolation", "background"]),
  )
})

test("a type's hook runs for every tool, refuses on a crash and on a hang", () => {
  const { hooks } = roleAgentSpec(readOnlyArchitectRules(), PIN, undefined)
  expect(hooks[HOOK_EVENT]).toEqual([
    {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: expect.stringContaining(HOOK_NO_VERDICT),
          timeout: HOOK_TIMEOUT_SECONDS,
          onFailure: HOOK_FAILURE_BLOCKS,
        },
      ],
    },
  ])
})

test("a role's system prompt carries the user's own instructions only when there are any", () => {
  expect(roleSystemPrompt(LAWS)).toContain(LAWS)
  expect(roleSystemPrompt(undefined)).not.toContain("instructions")
})

test("the user-level instructions are read from the configuration directory, and only from there", async () => {
  const home = await fixture()
  await mkdir(join(home, ".claude"), { recursive: true })
  await writeFile(join(home, ".claude", USER_INSTRUCTIONS_FILE), LAWS)
  await writeFile(join(home, USER_INSTRUCTIONS_FILE), "A project's instructions.")
  expect(await readUserInstructions({ [HOME_KEY]: home })).toBe(LAWS)
  const configured = await fixture()
  await writeFile(join(configured, USER_INSTRUCTIONS_FILE), "Configured laws.")
  expect(
    await readUserInstructions({ [HOME_KEY]: home, [CLAUDE_CONFIG_DIR_KEY]: configured }),
  ).toBe("Configured laws.")
})

test("a user-level file kept as a link is read where it leads, and no file is no instructions", async () => {
  const home = await fixture()
  await mkdir(join(home, ".claude"), { recursive: true })
  expect(await readUserInstructions({ [HOME_KEY]: home })).toBeUndefined()
  await writeFile(join(home, "dotfile.md"), LAWS)
  await symlink(join(home, "dotfile.md"), join(home, ".claude", USER_INSTRUCTIONS_FILE))
  expect(await readUserInstructions({ [HOME_KEY]: home })).toBe(LAWS)
})

test("a user-level file past the bound refuses, rather than cut the person's instructions", async () => {
  const home = await fixture()
  await writeFile(join(home, USER_INSTRUCTIONS_FILE), "x".repeat(MAX_USER_INSTRUCTIONS_BYTES + 1))
  const path = join(home, USER_INSTRUCTIONS_FILE)
  await expect(readUserInstructions({ [CLAUDE_CONFIG_DIR_KEY]: home })).rejects.toThrow(
    asRefusal(`${path} exceeds ${MAX_USER_INSTRUCTIONS_BYTES} bytes`),
  )
})

test("an environment that names no home refuses instead of reading a relative path", async () => {
  await expect(readUserInstructions({})).rejects.toThrow(
    asRefusal("the environment names no home for the user's instructions"),
  )
})

test("a type's definition and a role's record are private files the mod and the guard can read", async () => {
  const root = await fixture()
  const spec = roleAgentSpec(readOnlyArchitectRules(), PIN, undefined)
  const file = await writeRoleAgentSpec(root, spec)
  expect(JSON.parse(await readFileText(file))).toEqual(JSON.parse(JSON.stringify(spec)))
  expect((await stat(file)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  const record = { checkout: "/checkout", ...PIN }
  await writeRoleAgentRecord(root, record)
  const text = await readFileText(join(root, ROLE_RECORD_FILE))
  expect(parseRoleAgentRecord(text)).toEqual(record)
})

test.each([
  ["a crash", "exit 1"],
  ["a missing program", "/nonexistent/program"],
  ["a kill", "kill -9 $$"],
  ["silence", "exit 0"],
  ["text that is no verdict", "printf 'not json'"],
  ["a verdict cut short", `printf '{"hookSpecificOutput":{'`],
])("a role's hook command refuses on %s", (_, command) => {
  const run = Bun.spawnSync(["sh", "-c", refusingHookCommand(`sh -c ${shellQuote(command)}`)], {
    stderr: "pipe",
  })
  expect(run.exitCode).toBe(REFUSED)
  expect(run.stderr.toString()).toContain(HOOK_NO_VERDICT)
})

test.each([
  ["an abstention", "{}"],
  ["a verdict", '{"hookSpecificOutput":{"permissionDecision":"allow"}}'],
])("a role's hook command passes %s through unchanged", (_, answer) => {
  const run = Bun.spawnSync(["sh", "-c", refusingHookCommand(`printf %s ${shellQuote(answer)}`)])
  expect(run.exitCode).toBe(0)
  expect(run.stdout.toString()).toBe(answer)
})
