import { expect, test } from "bun:test"
import process from "node:process"
import { fileURLToPath } from "node:url"
import type { RoleSpec } from "../src/claude/roleContract.ts"
import {
  actionOfTool,
  BUILT_IN_TOOLS,
  MAX_ROLE_RULES,
  parseRoleRulesFile,
  parseRules,
  permittedTools,
  roleFlags,
  ruleVerdict,
} from "../src/claude/roleRules.ts"
import { implementingArchitectRules } from "../src/factoryContext.ts"
import { confinedCommand } from "../src/roleConfinement.ts"
import type { PermissionRule } from "../src/types.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"

const CHECKOUT = "/repo/.makina/checkout"
const CONFINEMENT = { checkout: CHECKOUT, repository: "/repo", gitDirectory: "/repo/.git/wt" }
const STATE_DIR = "/state/role"
const TOKEN = "bridge-secret-7f3a"
const AUTHORIZATION = "Authorization"
const PRE_TOOL_USE = "PreToolUse"
const HOOK_TIMEOUT_SECONDS = 30
const RULE_REFUSAL =
  "refused: role rule 0 must name an action, a resource and an allow or deny effect"
const BRIDGE_REFUSAL = "refused: role developer needs a loopback bridge URL and a bearer token"
/** The hook settings the role flags carry: one PreToolUse group of command hooks. */
interface PreToolUseSettings {
  hooks: Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]>
}

const CONFINEMENT_REFUSAL =
  "refused: role confinement must name absolute checkout, repository and gitDirectory paths"

/** A developer's rules with one task touch, the shape developerRules produces. */
const DEVELOPER_RULES: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: "src/a.ts", effect: "allow" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "makina_verify", resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "makina_task", resource: "*", effect: "deny" },
]

/** A role spec with every field valid, overridden per test. */
function roleSpec(overrides: Partial<RoleSpec> = {}): RoleSpec {
  return {
    sessionId: "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10",
    title: "developer",
    cwd: CHECKOUT,
    pin: { model: "haiku", effort: "low" },
    rules: DEVELOPER_RULES,
    env: {},
    stateDir: STATE_DIR,
    confinement: CONFINEMENT,
    bridge: { url: "http://127.0.0.1:4100/mcp", token: TOKEN },
    maskPaths: [STATE_DIR],
    ...overrides,
  }
}

test("a developer's rules allow its file tools and verify, never Bash, delegation or task", () => {
  const { allowedTools, disallowedTools } = roleFlags(roleSpec())
  expect(allowedTools).toEqual(
    expect.arrayContaining([
      "ToolSearch",
      "Read",
      "Grep",
      "Glob",
      "Write",
      "Edit",
      "mcp__makina__makina_verify",
    ]),
  )
  expect(allowedTools).not.toEqual(
    expect.arrayContaining(["Bash", "Task", "mcp__makina__makina_task"]),
  )
  expect(disallowedTools).toEqual(
    expect.arrayContaining([
      "Bash",
      "Task",
      "SendMessage",
      "ListAgents",
      "mcp__makina__makina_task",
    ]),
  )
})

test("every built-in tool is allowed or disallowed, never both, and the catalogue has no duplicates", () => {
  const { allowed, disallowed } = permittedTools(DEVELOPER_RULES)
  const union = new Set([...allowed, ...disallowed])
  for (const tool of BUILT_IN_TOOLS) {
    expect(union.has(tool)).toBe(true)
  }
  expect(allowed.filter((tool) => disallowed.includes(tool))).toEqual([])
  expect(new Set(BUILT_IN_TOOLS).size).toBe(BUILT_IN_TOOLS.length)
})

test("a read-only architect keeps shell and verification but loses edits, delegation and lifecycle tools", () => {
  const { allowed, disallowed } = permittedTools(readOnlyArchitectRules())
  expect(allowed).toEqual(expect.arrayContaining(["Bash", "Read", "mcp__makina__makina_verify"]))
  expect(disallowed).toEqual(
    expect.arrayContaining([
      "Write",
      "Edit",
      "NotebookEdit",
      "Task",
      "mcp__makina__makina_implement",
      "mcp__makina__makina_plan",
      "mcp__makina__makina_config",
      "mcp__makina__makina_task",
    ]),
  )
})

test("an implementing architect may edit and run shell but never start a nested lifecycle run", () => {
  const { allowed, disallowed } = permittedTools(implementingArchitectRules())
  expect(allowed).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]))
  expect(disallowed).toEqual(
    expect.arrayContaining(["mcp__makina__makina_implement", "mcp__makina__makina_repair"]),
  )
})

test("an edit allow shadowed by a later blanket deny is not allowed at the command line", () => {
  const shadowed: PermissionRule[] = [
    { action: "edit", resource: "src/a.ts", effect: "allow" },
    { action: "edit", resource: "*", effect: "deny" },
  ]
  const { allowed, disallowed } = permittedTools(shadowed)
  expect(allowed).not.toContain("Write")
  expect(disallowed).toEqual(expect.arrayContaining(["Write", "Edit"]))
})

test("actionOfTool names each built-in and bridge tool and leaves unknown tools unmapped", () => {
  const mapped: [string, string][] = [
    ["Read", "read"],
    ["Grep", "grep"],
    ["Glob", "glob"],
    ["Write", "edit"],
    ["Edit", "edit"],
    ["NotebookEdit", "edit"],
    ["Bash", "shell"],
    ["WebFetch", "webfetch"],
    ["WebSearch", "websearch"],
    ["Task", "subagent"],
    ["mcp__makina__makina_verify", "makina_verify"],
  ]
  for (const [tool, action] of mapped) {
    expect(actionOfTool(tool)).toBe(action)
  }
  for (const tool of [
    "SendMessage",
    "ToolSearch",
    "mcp__other__makina_verify",
    "mcp__makina__makina_nothing",
  ]) {
    expect(actionOfTool(tool)).toBeUndefined()
  }
})

test("ruleVerdict lets the last covering rule decide and denies a call no rule covers", () => {
  const plan: PermissionRule[] = [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "edit", resource: "docs/plans/0001-x/**", effect: "deny" },
  ]
  expect(ruleVerdict(plan, "edit", ["docs/plans/0001-x/PLAN.md"])).toBe("deny")
  expect(ruleVerdict(plan, "edit", ["src/a.ts"])).toBe("allow")
  expect(ruleVerdict([], "read", ["*"])).toBe("deny")
  const scoped: PermissionRule[] = [{ action: "shell", resource: "src/**", effect: "allow" }]
  expect(ruleVerdict(scoped, "shell", ["*"])).toBe("deny")
})

test("a plan-record glob also covers the absolute form of a candidate path", () => {
  const rules: PermissionRule[] = [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "edit", resource: "**/docs/plans/0001-x/**", effect: "deny" },
  ]
  const candidates = ["/repo/docs/plans/0001-x/PLAN.md", "docs/plans/0001-x/PLAN.md"]
  expect(ruleVerdict(rules, "edit", candidates)).toBe("deny")
})

test("parseRules refuses a non-list, an oversized list and malformed rules without changing them", () => {
  const malformed: unknown[] = [
    { action: "read", resource: "*", effect: "allow", extra: true },
    { action: "read", resource: "*", effect: "permit" },
    { action: "", resource: "*", effect: "allow" },
  ]
  const before = JSON.stringify(malformed)
  for (const rule of malformed) {
    expect(() => parseRules([rule])).toThrow(RULE_REFUSAL)
  }
  const listRefusal = `refused: role rules must be a list of at most ${MAX_ROLE_RULES} rules`
  expect(() => parseRules("read")).toThrow(listRefusal)
  const oversized = Array.from({ length: MAX_ROLE_RULES + 1 }, () => ({
    action: "read",
    resource: "*",
    effect: "allow",
  }))
  expect(() => parseRules(oversized)).toThrow(listRefusal)
  expect(JSON.stringify(malformed)).toBe(before)
})

test("parseRoleRulesFile refuses unknown keys, relative confinement and relative protected paths", () => {
  const valid = { rules: [], confinement: null, protectedPaths: [] }
  expect(parseRoleRulesFile(valid)).toEqual({ rules: [], confinement: null, protectedPaths: [] })
  expect(() => parseRoleRulesFile({ ...valid, extra: 1 })).toThrow(
    "refused: role rules file must hold exactly rules, confinement and protectedPaths",
  )
  const relative = { ...valid, confinement: { ...CONFINEMENT, checkout: "relative/checkout" } }
  expect(() => parseRoleRulesFile(relative)).toThrow(CONFINEMENT_REFUSAL)
  expect(() => parseRoleRulesFile({ ...valid, protectedPaths: ["state/role"] })).toThrow(
    "refused: role protectedPaths must be a list of absolute paths",
  )
})

test("roleFlags refuses a non-loopback bridge or an empty token and leaves the spec unchanged", () => {
  const remote = roleSpec({ bridge: { url: "http://example.com/mcp", token: TOKEN } })
  const tokenless = roleSpec({ bridge: { url: "http://127.0.0.1:4100/mcp", token: "" } })
  const before = JSON.stringify(remote)
  expect(() => roleFlags(remote)).toThrow(BRIDGE_REFUSAL)
  expect(() => roleFlags(tokenless)).toThrow(BRIDGE_REFUSAL)
  expect(JSON.stringify(remote)).toBe(before)
})

test("roleFlags refuses a malformed rule effect and relative confinement paths", () => {
  const badEffect = roleSpec({
    rules: [{ action: "read", resource: "*", effect: "maybe" as "allow" }],
  })
  expect(() => roleFlags(badEffect)).toThrow(RULE_REFUSAL)
  const relative = roleSpec({ confinement: { ...CONFINEMENT, gitDirectory: "wt" } })
  expect(() => roleFlags(relative)).toThrow(CONFINEMENT_REFUSAL)
})

test("the PreToolUse hook is one command run by this Bun on the hook program", () => {
  const { settings } = roleFlags(roleSpec())
  const groups = (settings as unknown as PreToolUseSettings).hooks[PRE_TOOL_USE]
  expect(groups).toHaveLength(1)
  expect(groups[0].matcher).toBe("*")
  const [hook] = groups[0].hooks as { type: string; command: string; timeout: number }[]
  expect(hook.type).toBe("command")
  expect(hook.timeout).toBe(HOOK_TIMEOUT_SECONDS)
  expect(hook.command).toBe(
    `'${process.execPath}' '${fileURLToPath(new URL("../src/claude/roleHook.ts", import.meta.url))}'`,
  )
})

test("the MCP config points only at the loopback bridge with the role's bearer token", () => {
  const { mcpConfig } = roleFlags(roleSpec())
  expect(mcpConfig).toEqual({
    mcpServers: {
      makina: {
        type: "http",
        url: "http://127.0.0.1:4100/mcp",
        headers: { [AUTHORIZATION]: `Bearer ${TOKEN}` },
      },
    },
  })
})

test("the rules file carries the rules, the confinement and the protected paths, never the bridge token", () => {
  const { rulesFile } = roleFlags(roleSpec())
  expect(rulesFile).toEqual({
    rules: DEVELOPER_RULES,
    confinement: CONFINEMENT,
    protectedPaths: [STATE_DIR],
  })
  expect(JSON.stringify(rulesFile)).not.toContain(TOKEN)
  expect(roleFlags(roleSpec({ confinement: undefined })).rulesFile).toMatchObject({
    confinement: null,
  })
})

const COMMAND = "echo hi"
const BIND_PREFIX = `exec bwrap --dev-bind / / '--ro-bind' '/repo' '/repo' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--bind' '/repo/.git/wt' '/repo/.git/wt'`

test("without masks the confined command keeps the OpenCode form exactly", () => {
  expect(confinedCommand(COMMAND, "/bin/bash", CONFINEMENT)).toBe(
    `${BIND_PREFIX} --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})

test("masks hide a directory behind a tmpfs and a file behind /dev/null, after the binds", () => {
  const masks = [
    { path: "/state/role", kind: "directory" as const },
    { path: "/state/role/bridge-token", kind: "file" as const },
  ]
  expect(confinedCommand(COMMAND, "/bin/bash", CONFINEMENT, masks)).toBe(
    `${BIND_PREFIX} '--tmpfs' '/state/role' '--ro-bind' '/dev/null' '/state/role/bridge-token' --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})
