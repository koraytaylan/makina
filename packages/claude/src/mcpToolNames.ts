/**
 * Claude Code's model-facing name for a tool an MCP server contributes: `mcp__<server>__<tool>`.
 * Every module that builds or matches such a name imports these helpers, so the spelling lives once.
 */

const MCP_TOOL_NAME_SEPARATOR = "__"
const MCP_TOOL_NAME_PREFIX = "mcp__"

/** The server name Claude Code gives the MCP server `serverKey` of the plugin `pluginName`, as tool names spell it. */
export function pluginMcpServerName(pluginName: string, serverKey: string): string {
  return `plugin_${pluginName}_${serverKey}`
}

/** The prefix shared by every tool of the MCP server `serverName`, including the separator. */
export function mcpToolPrefix(serverName: string): string {
  return `${MCP_TOOL_NAME_PREFIX}${serverName}${MCP_TOOL_NAME_SEPARATOR}`
}

/** The model-facing name of `tool` on the MCP server `serverName`. */
export function mcpToolName(serverName: string, tool: string): string {
  return `${mcpToolPrefix(serverName)}${tool}`
}
