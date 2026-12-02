import { expect, test } from "bun:test"
import { bareToolName, MAKINA_PERMISSIONS } from "@makina/core/permissions.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { roleAgentTools } from "../src/roleAgentTools.ts"
import { actionOfTool } from "../src/roleRules.ts"

const PLUGIN_TOOL_PREFIX = "mcp__plugin_makina_makina__"
const AGENT_VERIFY_TOOL = `${PLUGIN_TOOL_PREFIX}${bareToolName(MAKINA_PERMISSIONS.verify)}`

test("a role agent's tools are a role process's, on the mod's server, with no way to start an agent", () => {
  const { allowed, disallowed } = roleAgentTools(readOnlyArchitectRules())
  expect(allowed).toEqual(expect.arrayContaining(["Bash", "Read", AGENT_VERIFY_TOOL]))
  expect(allowed.filter((tool) => tool.startsWith("mcp__makina__"))).toEqual([])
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
  expect(actionOfTool(`${PLUGIN_TOOL_PREFIX}host_poll`)).toBeUndefined()
})
