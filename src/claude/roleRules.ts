/**
 * Maps one role's PermissionRule[] onto the Claude Code command line (allowed and disallowed tools,
 * the PreToolUse hook settings and the MCP config) and onto the rules file that hook reads. Rules keep
 * the host's own vocabulary; this module decides which Claude tools each action covers.
 */

import process from "node:process"
import { fileURLToPath } from "node:url"
import { asRefusal } from "../errorMessage.ts"
import { bareToolName, MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import { hasExactKeys, isPlainRecord } from "../record.ts"
import { type Confinement, shellQuote } from "../roleConfinement.ts"
import { sha256Hex } from "../sha256.ts"
import { touchCovers } from "../touchClaims.ts"
import type { PermissionRule } from "../types.ts"
import { BEARER_SCHEME, LOOPBACK_HOST, ROLE_SESSION_HEADER } from "./bridgeProtocol.ts"
import type { RoleFlags, RoleSpec } from "./roleContract.ts"

/** The name the role's HTTP MCP server is configured under; its tools are `mcp__<name>__<tool>`. */
const ROLE_MCP_SERVER = MAKINA_TOOL_NAMESPACE.name
const MAX_ROLE_RULES = 512
const MAX_RULE_TEXT_LENGTH = 4096
/**
 * Seconds Claude Code waits for one PreToolUse hook run. A timed-out or crashed hook would
 * otherwise let the call through, so the hook is registered with `onFailure: "block"`.
 */
const HOOK_TIMEOUT_SECONDS = 30
const HOOK_PROGRAM = fileURLToPath(new URL("./roleHook.ts", import.meta.url))
const HOOK_EVENT = "PreToolUse"
/** The hook setting that makes a crashed, unreadable or timed-out run block the call (Claude Code 2.1.295 or later). */
const HOOK_FAILURE_BLOCKS = "block"
/** The setting that refuses cross-session messages to a role, so an idle role never starts a turn. */
const CROSS_SESSION_INBOUND = "refuse"
const AUTHORIZATION_HEADER = "Authorization"
/** Claude Code's name for a tool an MCP server contributes is mcp__<server>__<tool>; this is the prefix of the role server's tools. */
const BRIDGE_TOOL_PREFIX = `mcp__${ROLE_MCP_SERVER}__`
const RULE_KEYS = ["action", "resource", "effect"]
const CONFINEMENT_KEYS = ["checkout", "repository", "gitDirectory"]
const RULES_FILE_KEYS = ["rules", "confinement", "protectedPaths"]

/** The built-in tool catalogue of Claude Code 2.1.312, as its init events list them. */
const BUILT_IN_TOOL_NAMES =
  "Bash CronCreate CronDelete CronList DesignSync Edit EnterWorktree ExitWorktree Glob Grep " +
  "ListAgents Monitor NotebookEdit PushNotification Read RemoteTrigger ReportFindings " +
  "ScheduleWakeup SendMessage Skill Task TaskCreate TaskGet TaskList TaskStop TaskUpdate " +
  "ToolSearch WebFetch WebSearch Workflow Write"
const BUILT_IN_TOOLS: readonly string[] = BUILT_IN_TOOL_NAMES.split(" ")

/** Tools every role may use whatever its rules say: they only load other tool definitions. */
const ALWAYS_ALLOWED_TOOLS: readonly string[] = ["ToolSearch"]

/** The rule action each built-in role tool exercises. A built-in tool outside this map is never allowed. */
const TOOL_ACTIONS: ReadonlyMap<string, string> = new Map([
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
])

const MAKINA_PERMISSION_NAMES: readonly string[] = Object.values(MAKINA_PERMISSIONS)

/** The rules file the hook reads: the rules, the confinement of its writes and shell, and the paths it protects. */
interface RoleRulesFile {
  rules: PermissionRule[]
  confinement: Confinement | null
  /** Role state the role may not read, write or see: state directories and the bridge credential. */
  protectedPaths: string[]
}

/**
 * The SHA-256 the engine seals a role's rules file with: the digest of the exact text it writes, which
 * the hook verifies before it judges any call.
 */
function rulesFileDigest(rulesFile: Readonly<Record<string, unknown>>): string {
  return sha256Hex(JSON.stringify(rulesFile))
}

/**
 * The Claude tool name of a role's bridge tool. The engine serves each tool under its bare MCP name
 * (toMcpTool), so the name Claude Code reports is the permission without its namespace prefix.
 */
function bridgeToolName(permission: string): string {
  return `${BRIDGE_TOOL_PREFIX}${bareToolName(permission)}`
}

/** The rule action a Claude tool call exercises, or undefined for a tool no rule covers. */
function actionOfTool(toolName: string): string | undefined {
  const builtIn = TOOL_ACTIONS.get(toolName)
  if (builtIn !== undefined) {
    return builtIn
  }
  if (!toolName.startsWith(BRIDGE_TOOL_PREFIX)) {
    return undefined
  }
  const bare = toolName.slice(BRIDGE_TOOL_PREFIX.length)
  return MAKINA_PERMISSION_NAMES.find((name) => bareToolName(name) === bare)
}

/** Whether a rule's action text covers `action`; `*` covers every action. */
function actionMatches(ruleAction: string, action: string): boolean {
  return ruleAction === "*" || ruleAction === action
}

/**
 * Whether a rule's resource covers one candidate. A resource-less call (candidate `*`) is covered
 * only by `*`; a path candidate matches as a touch claim does.
 */
function resourceMatches(ruleResource: string, candidate: string): boolean {
  if (candidate === "*") {
    return ruleResource === "*"
  }
  return ruleResource === "*" || touchCovers(ruleResource, candidate)
}

/** The last rule covering the action and a candidate decides the call; no covering rule denies it. */
function ruleVerdict(
  rules: readonly PermissionRule[],
  action: string,
  candidates: readonly string[],
): "allow" | "deny" {
  const rule = rules.findLast(
    (candidate) =>
      actionMatches(candidate.action, action) &&
      candidates.some((resource) => resourceMatches(candidate.resource, resource)),
  )
  return rule?.effect ?? "deny"
}

/** Whether an allow rule covers `action` with no later blanket deny; specific denies stay per-call. */
function actionAllowedAnywhere(rules: readonly PermissionRule[], action: string): boolean {
  return rules.some(
    (rule, index) =>
      rule.effect === "allow" &&
      actionMatches(rule.action, action) &&
      !rules
        .slice(index + 1)
        .some(
          (later) =>
            later.effect === "deny" &&
            later.resource === "*" &&
            actionMatches(later.action, action),
        ),
  )
}

/**
 * The bare MCP names of the core tools a role's rules allow, which its bridge registration offers.
 * Only the names; the enforcement of each call stays with the rules and the role hook.
 */
function bridgeToolNamesOf(rules: readonly PermissionRule[]): string[] {
  return MAKINA_PERMISSION_NAMES.filter((permission) =>
    actionAllowedAnywhere(rules, permission),
  ).map(bareToolName)
}

/** The Claude tools a role's rules allow, and the built-in and bridge tools they leave disallowed. */
function permittedTools(rules: readonly PermissionRule[]): {
  allowed: string[]
  disallowed: string[]
} {
  const allowed = new Set(ALWAYS_ALLOWED_TOOLS)
  for (const [tool, action] of TOOL_ACTIONS) {
    if (actionAllowedAnywhere(rules, action)) {
      allowed.add(tool)
    }
  }
  for (const permission of MAKINA_PERMISSION_NAMES) {
    if (actionAllowedAnywhere(rules, permission)) {
      allowed.add(bridgeToolName(permission))
    }
  }
  const disallowed = [
    ...BUILT_IN_TOOLS.filter((tool) => !allowed.has(tool)),
    ...MAKINA_PERMISSION_NAMES.map(bridgeToolName).filter((tool) => !allowed.has(tool)),
  ]
  return { allowed: [...allowed], disallowed }
}

/** Whether `value` is a non-empty string within the rule text bound. */
function isRuleText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_RULE_TEXT_LENGTH
}

/** Whether `value` is an absolute path within the rule text bound. */
function isAbsoluteRulePath(value: unknown): value is string {
  return isRuleText(value) && value.startsWith("/")
}

/**
 * Validates a role's rules, refusing any unknown key, malformed rule or oversized list. The same
 * validator checks the spec when flags are built and the file when the hook reads it.
 */
function parseRules(value: unknown): PermissionRule[] {
  if (!Array.isArray(value) || value.length > MAX_ROLE_RULES) {
    throw new Error(asRefusal(`role rules must be a list of at most ${MAX_ROLE_RULES} rules`))
  }
  return value.map((rule: unknown, index) => {
    if (
      !(
        isPlainRecord(rule) &&
        hasExactKeys(rule, RULE_KEYS) &&
        isRuleText(rule.action) &&
        isRuleText(rule.resource) &&
        (rule.effect === "allow" || rule.effect === "deny")
      )
    ) {
      throw new Error(
        asRefusal(`role rule ${index} must name an action, a resource and an allow or deny effect`),
      )
    }
    return { action: rule.action, resource: rule.resource, effect: rule.effect }
  })
}

/** Validates the confinement of a rules file: `null` for none, else its three absolute paths. */
function parseConfinement(value: unknown): Confinement | null {
  if (value === null) {
    return null
  }
  if (
    !(
      isPlainRecord(value) &&
      hasExactKeys(value, CONFINEMENT_KEYS) &&
      isAbsoluteRulePath(value.checkout) &&
      isAbsoluteRulePath(value.repository) &&
      isAbsoluteRulePath(value.gitDirectory)
    )
  ) {
    throw new Error(
      asRefusal("role confinement must name absolute checkout, repository and gitDirectory paths"),
    )
  }
  return {
    checkout: value.checkout,
    repository: value.repository,
    gitDirectory: value.gitDirectory,
  }
}

/** Validates a rules file as the hook reads it, failing closed on any unknown or malformed field. */
function parseRoleRulesFile(value: unknown): RoleRulesFile {
  if (!(isPlainRecord(value) && hasExactKeys(value, RULES_FILE_KEYS))) {
    throw new Error(
      asRefusal("role rules file must hold exactly rules, confinement and protectedPaths"),
    )
  }
  if (!(Array.isArray(value.protectedPaths) && value.protectedPaths.every(isAbsoluteRulePath))) {
    throw new Error(asRefusal("role protectedPaths must be a list of absolute paths"))
  }
  return {
    rules: parseRules(value.rules),
    confinement: parseConfinement(value.confinement),
    protectedPaths: [...value.protectedPaths],
  }
}

/** Whether `value` is a loopback HTTP endpoint, the only place a role may reach its bridge. */
function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" && url.hostname === LOOPBACK_HOST
  } catch {
    return false
  }
}

/** The PreToolUse command hook settings: one hook for every tool, run by this process's Bun. */
function hookSettings(): Record<string, unknown> {
  const command = `${shellQuote(process.execPath)} ${shellQuote(HOOK_PROGRAM)}`
  return {
    // A host message sent to a role must not wake it into an unsolicited turn.
    crossSessionInbound: CROSS_SESSION_INBOUND,
    hooks: {
      [HOOK_EVENT]: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command,
              timeout: HOOK_TIMEOUT_SECONDS,
              onFailure: HOOK_FAILURE_BLOCKS,
            },
          ],
        },
      ],
    },
  }
}

/**
 * The claude command line parts for one role. Validates the spec first and throws a refusal for any
 * field the enforcement cannot honour, so a role never starts with rules it cannot apply.
 */
function roleFlags(spec: RoleSpec): RoleFlags {
  if (!isLoopbackUrl(spec.bridge.url) || spec.bridge.token.length === 0) {
    throw new Error(asRefusal(`role ${spec.title} needs a loopback bridge URL and a bearer token`))
  }
  const rulesFile = parseRoleRulesFile({
    rules: spec.rules,
    confinement: spec.confinement ?? null,
    protectedPaths: spec.maskPaths,
  })
  const { allowed, disallowed } = permittedTools(rulesFile.rules)
  return {
    allowedTools: allowed,
    disallowedTools: disallowed,
    settings: hookSettings(),
    rulesFile: { ...rulesFile },
    mcpConfig: {
      mcpServers: {
        [ROLE_MCP_SERVER]: {
          type: "http",
          url: spec.bridge.url,
          // The bridge requires the session header to name the token's own role, so both travel together.
          headers: {
            [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} ${spec.bridge.token}`,
            [ROLE_SESSION_HEADER]: spec.sessionId,
          },
        },
      },
    },
  }
}

export {
  AUTHORIZATION_HEADER,
  actionOfTool,
  BUILT_IN_TOOLS,
  bridgeToolNamesOf,
  CROSS_SESSION_INBOUND,
  HOOK_EVENT,
  HOOK_FAILURE_BLOCKS,
  HOOK_TIMEOUT_SECONDS,
  MAX_ROLE_RULES,
  parseRoleRulesFile,
  parseRules,
  permittedTools,
  type RoleRulesFile,
  roleFlags,
  rulesFileDigest,
  ruleVerdict,
  TOOL_ACTIONS,
}
