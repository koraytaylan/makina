import { expect, test } from "bun:test"
import { MOD_PLUGIN_NAME } from "@makina/claude-guard/hooks/guardSupport.ts"
import { bareToolName, MAKINA_MCP_SERVER, MAKINA_PERMISSIONS } from "@makina/core/permissions.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { BRIDGE_HELLO_TOOL } from "../src/bridgeProtocol.ts"
import { mcpToolName, pluginMcpServerName } from "../src/mcpToolNames.ts"
import { roleAgentTools } from "../src/roleAgentTools.ts"
import { actionOfTool } from "../src/roleRules.ts"

/** The server a role agent reaches makina's tools on: the mod plugin's own. */
const PLUGIN_SERVER = pluginMcpServerName(MOD_PLUGIN_NAME, MAKINA_MCP_SERVER)
const AGENT_VERIFY_TOOL = mcpToolName(PLUGIN_SERVER, bareToolName(MAKINA_PERMISSIONS.verify))
const AGENT_VALIDATE_TOOL = mcpToolName(
  PLUGIN_SERVER,
  bareToolName(MAKINA_PERMISSIONS.validatePlan),
)

test("a role agent's tools are a role process's, on the mod's server, with no way to start an agent", () => {
  const { allowed, disallowed } = roleAgentTools(readOnlyArchitectRules())
  expect(allowed).toEqual([
    "ToolSearch",
    "Read",
    "Grep",
    "Glob",
    "Bash",
    "WebFetch",
    "WebSearch",
    AGENT_VERIFY_TOOL,
    AGENT_VALIDATE_TOOL,
  ])
  expect(disallowed).toEqual(expect.arrayContaining(["Agent", "Task"]))
  expect(allowed.filter((tool) => disallowed.includes(tool))).toEqual([])
})

test("the hook reads a role agent's engine tool as the permission it is", () => {
  expect(actionOfTool(AGENT_VERIFY_TOOL)).toBe(MAKINA_PERMISSIONS.verify)
})

test("a rule that allows everything still gives a role agent no way to start an agent", () => {
  const everything: PermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }]
  const { allowed } = roleAgentTools(everything)
  expect(allowed).not.toContain("Task")
  expect(allowed).not.toContain("Agent")
})

test("the mod's bridge tools are no tool of any role", () => {
  expect(actionOfTool(mcpToolName(PLUGIN_SERVER, BRIDGE_HELLO_TOOL))).toBeUndefined()
})
