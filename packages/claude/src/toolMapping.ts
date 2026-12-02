/**
 * Maps the core's tools to MCP definitions. Names come from the permission
 * registry with the shared namespace prefix removed, so the model-facing name
 * and the permission a role rule names can never drift apart.
 */

import { bareToolName } from "@makina/core/permissions.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import type { ToMcpTool } from "./contract.ts"

/** The MCP name of a tool: its permission's bare name, or its own name when it has no permission. */
function bareNameOf(tool: MakinaTool): string {
  if (tool.permission === undefined) {
    return tool.name
  }
  return bareToolName(tool.permission)
}

/**
 * Converts one core tool. A tool with a permission takes its bare permission
 * name; a tool without one keeps its own bare name.
 */
const toMcpTool: ToMcpTool = (tool: MakinaTool) => ({
  name: bareNameOf(tool),
  description: tool.description,
  inputSchema: tool.input,
})

export { toMcpTool }
