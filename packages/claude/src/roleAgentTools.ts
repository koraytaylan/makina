/** The tool lists of a role agent's type, derived from the same rules as a role process's. */

import type { PermissionRule } from "@makina/core/types.ts"
import { BRIDGE_TOOL_PREFIX, permittedTools, ROLE_AGENT_TOOL_PREFIX } from "./roleRules.ts"
import { AGENT_TOOL, TASK_TOOL } from "./roleToolNames.ts"

/** A role process's name of a tool, as a role agent's type names it. */
function roleAgentToolName(tool: string): string {
  if (tool.startsWith(BRIDGE_TOOL_PREFIX)) {
    return `${ROLE_AGENT_TOOL_PREFIX}${tool.slice(BRIDGE_TOOL_PREFIX.length)}`
  }
  return tool
}

/**
 * The tool lists of a role agent's type: the same as a role process's, spelled for the mod's server, with no way to
 * start a nested agent. A type always names its tools, since one that names none gets every tool of the session.
 */
function roleAgentTools(rules: readonly PermissionRule[]): {
  allowed: string[]
  disallowed: string[]
} {
  const { allowed, disallowed } = permittedTools(rules)
  return {
    allowed: allowed.filter((tool) => tool !== TASK_TOOL).map(roleAgentToolName),
    disallowed: [...new Set([...disallowed.map(roleAgentToolName), TASK_TOOL, AGENT_TOOL])],
  }
}

export { roleAgentTools }
