import { expect, test } from "bun:test"
import type { McpToolDefinition } from "../src/claude/contract.ts"
import { mcpToolNameOf, toMcpTool } from "../src/claude/toolMapping.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
import type { MakinaTool } from "../src/plugin.ts"
import { verifyToolDefinition } from "../src/verifyTool.ts"
import { harness, initialize } from "./claudeMcpHarness.ts"

/** Model-facing names of the core tools, in code-unit order. */
const CORE_TOOL_NAMES = [
  "config",
  "implement",
  "plan",
  "repair",
  "repair_feedback",
  "task",
  "validate_plan",
  "verify",
] as const

test("every permission maps to its bare name with no makina prefix", () => {
  const names = Object.values(MAKINA_PERMISSIONS).map((permission) => mcpToolNameOf(permission))
  expect([...names].sort(compareCodeUnits)).toEqual([
    "config",
    "implement",
    "plan",
    "repair",
    "repair_feedback",
    "task",
    "verify",
  ])
  for (const name of names) {
    expect(name.startsWith("makina")).toBe(false)
  }
})

test("a permission-bearing tool keeps its description and schema and takes its permission's bare name", () => {
  const core: MakinaTool = {
    name: "plan",
    description: "plans",
    input: { type: "object", properties: { plan: { type: "string" } } },
    permission: MAKINA_PERMISSIONS.plan,
    execute: () => Promise.resolve({ content: "" }),
  }
  expect(toMcpTool(core)).toEqual({
    name: "plan",
    description: "plans",
    inputSchema: { type: "object", properties: { plan: { type: "string" } } },
  })
})

test("a tool without a permission keeps its own bare name", () => {
  const validate: MakinaTool = {
    name: "validate_plan",
    description: "validates",
    input: { type: "object" },
    execute: () => Promise.resolve({ content: "" }),
  }
  expect(toMcpTool(validate).name).toBe("validate_plan")
})

test("tools/list advertises exactly the core tool names", async () => {
  const stub = (name: string, permission?: MakinaTool["permission"]): MakinaTool => ({
    name,
    description: `${name} tool`,
    input: { type: "object" },
    ...optionalPermission(permission),
    execute: () => Promise.resolve({ content: "" }),
  })
  const core: MakinaTool[] = [
    stub("plan", MAKINA_PERMISSIONS.plan),
    stub("repair_feedback", MAKINA_PERMISSIONS.repairFeedback),
    stub("repair", MAKINA_PERMISSIONS.repair),
    stub("config", MAKINA_PERMISSIONS.config),
    stub("implement", MAKINA_PERMISSIONS.implement),
    stub("task", MAKINA_PERMISSIONS.task),
    stub("validate_plan"),
    verifyToolDefinition(),
  ]
  const h = harness({ tools: core.map(toMcpTool) })
  await initialize(h)
  const reply = (await h.send('{"jsonrpc":"2.0","id":13,"method":"tools/list"}')) as {
    result: { tools: McpToolDefinition[] }
  }
  expect(reply.result.tools.map((tool) => tool.name).sort(compareCodeUnits)).toEqual([
    ...CORE_TOOL_NAMES,
  ])
})

/** The permission field of a stub tool, present only when the stub names one. */
function optionalPermission(permission: MakinaTool["permission"]): {
  permission?: MakinaTool["permission"]
} {
  if (permission === undefined) {
    return {}
  }
  return { permission }
}
