/**
 * Maps one role's PermissionRule[] onto the Claude Code command line (allowed and disallowed tools,
 * the PreToolUse hook settings and the MCP config) and onto the rules file that hook reads. Rules keep
 * the host's own vocabulary; this module decides which Claude tools each action covers.
 */

import { MOD_PLUGIN_NAME } from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { bareToolName, MAKINA_MCP_SERVER, MAKINA_PERMISSIONS } from "@makina/core/permissions.ts"
import { hasExactKeys, isPlainRecord } from "@makina/core/record.ts"
import type { Confinement } from "@makina/core/roleConfinement.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { touchCovers } from "@makina/core/touchClaims.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { mcpToolPrefix, pluginMcpServerName } from "./mcpToolNames.ts"
import { parseRoleEnvironment } from "./roleEnv.ts"

const MAX_ROLE_RULES = 512
/** The unit the rules-file bound is named in. */
const BYTES_PER_KIBIBYTE = 1024
/** Bound on the serialized rules file the hook reads whole; a larger file is refused at spawn and by the hook, never truncated. */
const MAX_RULES_FILE_KIBIBYTES = 256
const MAX_RULES_FILE_BYTES = MAX_RULES_FILE_KIBIBYTES * BYTES_PER_KIBIBYTE
const MAX_RULE_TEXT_LENGTH = 4096
/** The prefix of the role server's tool names, as Claude Code spells MCP tools. */
const BRIDGE_TOOL_PREFIX = mcpToolPrefix(MAKINA_MCP_SERVER)
/** The same prefix for a role agent, which reaches those tools on the mod's own plugin server. */
const ROLE_AGENT_TOOL_PREFIX = mcpToolPrefix(
  pluginMcpServerName(MOD_PLUGIN_NAME, MAKINA_MCP_SERVER),
)
const RULE_KEYS = ["action", "resource", "effect"]
const CONFINEMENT_KEYS = ["checkout", "repository", "gitDirectory", "commonDirectory"]
const RULES_FILE_KEYS = ["rules", "confinement", "protectedPaths", "environment"]

/** The built-in tool catalogue of Claude Code 2.1.312, as its init events list them. */
const BUILT_IN_TOOL_NAMES =
  "Bash CronCreate CronDelete CronList DesignSync Edit EnterWorktree ExitWorktree Glob Grep " +
  "ListAgents Monitor NotebookEdit PushNotification Read RemoteTrigger ReportFindings " +
  "ScheduleWakeup SendMessage Skill Task TaskCreate TaskGet TaskList TaskStop TaskUpdate " +
  "ToolSearch WebFetch WebSearch Workflow Write"
const BUILT_IN_TOOLS: readonly string[] = BUILT_IN_TOOL_NAMES.split(" ")

/** Tools every role may use whatever its rules say: they only load other tool definitions. */
const ALWAYS_ALLOWED_TOOLS: readonly string[] = ["ToolSearch"]

/**
 * What every Claude Code role is told about the host tools its packet names, in its system prompt:
 * Claude Code may list an MCP tool by name only until ToolSearch loads it, and a role that takes
 * such a tool for missing reports that the host's gates could not be run.
 */
const ROLE_TOOL_GUIDANCE =
  "The host tools your packet names, such as verify, are MCP tools: each one's full name ends in the name the packet " +
  "uses. A host tool that is not among your loaded tools is deferred, not missing: load it with ToolSearch, naming " +
  "it in the query, then call it. Never report a host tool as unavailable, or skip the check it runs, before " +
  "ToolSearch has failed to find it."

/** The tool that starts a subagent, as a role process knows it. */
const TASK_TOOL = "Task"

/** The built-in search tool whose path defaults to the checkout when it names none. */
const GREP_TOOL = "Grep"
/** The built-in file-pattern tool, judged by its own pattern rules. */
const GLOB_TOOL = "Glob"

/** The rule action each built-in role tool exercises. A built-in tool outside this map is never allowed. */
const TOOL_ACTIONS: ReadonlyMap<string, string> = new Map([
  ["Read", "read"],
  [GREP_TOOL, "grep"],
  [GLOB_TOOL, "glob"],
  ["Write", "edit"],
  ["Edit", "edit"],
  ["NotebookEdit", "edit"],
  ["Bash", "shell"],
  ["WebFetch", "webfetch"],
  ["WebSearch", "websearch"],
  [TASK_TOOL, "subagent"],
])

const MAKINA_PERMISSION_NAMES: readonly string[] = Object.values(MAKINA_PERMISSIONS)

/**
 * The rules file the hook reads: the rules, the confinement of its writes and shell, the paths it protects and
 * the environment that scopes the role, so the hook needs nothing from its own process to judge a call.
 */
interface RoleRulesFile {
  rules: PermissionRule[]
  confinement: Confinement | null
  /** Role state the role may not read, write or see: state directories and the bridge credential. */
  protectedPaths: string[]
  /** The exact environment of the role's shell, from which its readable and writable trees are derived. */
  environment: Record<string, string>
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
  const prefix = [BRIDGE_TOOL_PREFIX, ROLE_AGENT_TOOL_PREFIX].find((candidate) =>
    toolName.startsWith(candidate),
  )
  if (prefix === undefined) {
    return undefined
  }
  const bare = toolName.slice(prefix.length)
  return MAKINA_PERMISSION_NAMES.find((name) => bareToolName(name) === bare)
}

/** Whether a call goes to the engine over the mod's server, where it must carry its role's identity. */
function isRoleAgentEngineTool(toolName: string): boolean {
  return toolName.startsWith(ROLE_AGENT_TOOL_PREFIX)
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

/** Whether `rules` leave the role a shell: an allow covers the shell action with no later blanket deny. */
function allowsShell(rules: readonly PermissionRule[]): boolean {
  return actionAllowedAnywhere(rules, "shell")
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
      isAbsoluteRulePath(value.gitDirectory) &&
      isAbsoluteRulePath(value.commonDirectory)
    )
  ) {
    throw new Error(
      asRefusal(
        "role confinement must name absolute checkout, repository, gitDirectory and commonDirectory paths",
      ),
    )
  }
  return {
    checkout: value.checkout,
    repository: value.repository,
    gitDirectory: value.gitDirectory,
    commonDirectory: value.commonDirectory,
  }
}

/** Validates a rules file as the hook reads it, failing closed on any unknown or malformed field. */
function parseRoleRulesFile(value: unknown): RoleRulesFile {
  if (!(isPlainRecord(value) && hasExactKeys(value, RULES_FILE_KEYS))) {
    throw new Error(
      asRefusal(
        "role rules file must hold exactly rules, confinement, protectedPaths and environment",
      ),
    )
  }
  if (!(Array.isArray(value.protectedPaths) && value.protectedPaths.every(isAbsoluteRulePath))) {
    throw new Error(asRefusal("role protectedPaths must be a list of absolute paths"))
  }
  return {
    rules: parseRules(value.rules),
    confinement: parseConfinement(value.confinement),
    protectedPaths: [...value.protectedPaths],
    environment: parseRoleEnvironment(value.environment),
  }
}

export {
  actionOfTool,
  allowsShell,
  BRIDGE_TOOL_PREFIX,
  BUILT_IN_TOOLS,
  BYTES_PER_KIBIBYTE,
  bridgeToolNamesOf,
  GLOB_TOOL,
  GREP_TOOL,
  isRoleAgentEngineTool,
  MAX_ROLE_RULES,
  MAX_RULE_TEXT_LENGTH,
  MAX_RULES_FILE_BYTES,
  parseConfinement,
  parseRoleRulesFile,
  parseRules,
  permittedTools,
  ROLE_AGENT_TOOL_PREFIX,
  ROLE_TOOL_GUIDANCE,
  type RoleRulesFile,
  rulesFileDigest,
  ruleVerdict,
  TASK_TOOL,
  TOOL_ACTIONS,
}
