/**
 * Maps the core's tools to MCP definitions. Names come from the permission
 * registry with the shared namespace prefix removed, so the model-facing name
 * and the permission a role rule names can never drift apart.
 */

import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import type { MakinaTool } from "../plugin.ts"
import type { ClaudePermissionName, McpToolNameOf, ToMcpTool } from "./contract.ts"

/** Prefix every permission name carries; MCP tool names are the bare remainder. */
const NAMESPACE_PREFIX = `${MAKINA_TOOL_NAMESPACE.name}_`

/** Bare MCP name of every permission, built once from the registry. */
const BARE_NAMES: ReadonlyMap<ClaudePermissionName, string> = new Map(
  (Object.values(MAKINA_PERMISSIONS) as ClaudePermissionName[]).map((permission) => {
    if (!permission.startsWith(NAMESPACE_PREFIX)) {
      throw new Error(`permission ${permission} lacks the ${NAMESPACE_PREFIX} namespace prefix`)
    }
    return [permission, permission.slice(NAMESPACE_PREFIX.length)]
  }),
)

/** Model-facing MCP name of a core permission; a permission outside the registry is a configuration error. */
export const mcpToolNameOf: McpToolNameOf = (permission) => {
  const name = BARE_NAMES.get(permission)
  if (name === undefined) {
    throw new Error(`no MCP tool name for permission ${permission}`)
  }
  return name
}

/**
 * Converts one core tool. A tool with a permission takes its bare permission
 * name; a tool without one (validate_plan) keeps its own bare name.
 */
export const toMcpTool: ToMcpTool = (tool: MakinaTool) => ({
  name: tool.permission === undefined ? tool.name : mcpToolNameOf(tool.permission),
  description: tool.description,
  inputSchema: tool.input,
})
