import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import type { ToolCalling } from "./types.ts"

/**
 * Permission names of the plugin's own tools: the registered tool permissions
 * and every role allow/deny rule refer to these, so a rule can never name a
 * permission that no tool is registered under.
 */
export const MAKINA_PERMISSIONS = {
  plan: "makina_plan",
  repair: "makina_repair",
  repairFeedback: "makina_repair_feedback",
  config: "makina_config",
  implement: "makina_implement",
  verify: "makina_verify",
  validatePlan: "makina_validate_plan",
  watch: "makina_watch",
} as const

/** The name of one core tool permission, keyed by MAKINA_PERMISSIONS. */
export type MakinaPermissionName = (typeof MAKINA_PERMISSIONS)[keyof typeof MAKINA_PERMISSIONS]

/** The boolean `makina_verify` argument that runs every approved check in order, spelled `all=true` in prompts and the tool description. */
export const VERIFY_ALL_ARGUMENT = "all" as const

/** The tool namespace shared by every Makina tool registration, so each registrar declares it identically. */
export const MAKINA_TOOL_NAMESPACE = {
  name: "makina",
  description: "Makina plan factory tooling",
} as const

/** Prefix every permission name carries; a tool's model-facing MCP name is the bare remainder after it. */
export const MAKINA_PERMISSION_PREFIX = `${MAKINA_TOOL_NAMESPACE.name}_`

/** The MCP server key the plugin and every role's MCP config configure the tool namespace under. */
export const MAKINA_MCP_SERVER = MAKINA_TOOL_NAMESPACE.name

/** The bare name of a permission, which its tool is served under; a name outside the namespace is a configuration error. */
export function bareToolName(permission: string): string {
  if (!permission.startsWith(MAKINA_PERMISSION_PREFIX)) {
    throw new Error(
      `permission ${permission} lacks the ${MAKINA_PERMISSION_PREFIX} namespace prefix`,
    )
  }
  return permission.slice(MAKINA_PERMISSION_PREFIX.length)
}

/**
 * The name a prompt gives a core tool by its permission, on the host that calls it: the bare MCP name
 * on a direct host, and the permission name the Code Mode host registers otherwise. This is the one
 * mapping from a permission to its model-facing name.
 */
export function permissionCallName(toolCalling: ToolCalling, permission: string): string {
  if (toolCalling === "direct") {
    return bareToolName(permission)
  }
  return permission
}

/**
 * How a message names the implementation step, optionally for one plan: the slash command on a Code
 * Mode host, and the core tool on a direct host, which registers no such command.
 */
export function implementInvocation(toolCalling: ToolCalling, plan?: string): string {
  if (toolCalling === "direct") {
    const tool = `the ${permissionCallName(toolCalling, MAKINA_PERMISSIONS.implement)} tool`
    if (plan === undefined) {
      return tool
    }
    return `${tool} with plan ${plan}`
  }
  if (plan === undefined) {
    return `/${IMPLEMENT_COMMAND_NAME}`
  }
  return `/${IMPLEMENT_COMMAND_NAME} ${plan}`
}

/** Frame a Makina tool's result value as the JSON text every host returns to the model. */
export function toolResult(value: unknown): { content: string } {
  return { content: JSON.stringify(value) }
}
