import { expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import {
  bareToolName,
  implementInvocation,
  MAKINA_PERMISSIONS,
  permissionCallName,
} from "../src/permissions.ts"

test("tool permission names keep their external spelling", () => {
  expect(Object.values(MAKINA_PERMISSIONS).sort()).toEqual([
    "makina_config",
    "makina_implement",
    "makina_plan",
    "makina_repair",
    "makina_repair_feedback",
    "makina_task",
    "makina_validate_plan",
    "makina_verify",
  ])
})

test("a host names a core tool by its bare name when it calls tools directly, and by its permission name in Code Mode otherwise", () => {
  const implement = bareToolName(MAKINA_PERMISSIONS.implement)
  expect(implement).toBe("implement")
  expect(permissionCallName("direct", MAKINA_PERMISSIONS.implement)).toBe(implement)
  expect(permissionCallName("code-mode", MAKINA_PERMISSIONS.implement)).toBe("makina_implement")
})

/** The bare MCP name a direct host gives each core tool, spelled out per permission key. */
const BARE_TOOL_NAMES: Record<keyof typeof MAKINA_PERMISSIONS, string> = {
  plan: "plan",
  repair: "repair",
  repairFeedback: "repair_feedback",
  config: "config",
  implement: "implement",
  task: "task",
  verify: "verify",
  validatePlan: "validate_plan",
}

test("every core tool is named by its bare name on a direct host and its permission name in Code Mode", () => {
  expect(Object.keys(BARE_TOOL_NAMES).sort(compareCodeUnits)).toEqual(
    Object.keys(MAKINA_PERMISSIONS).sort(compareCodeUnits),
  )
  for (const [key, permission] of Object.entries(MAKINA_PERMISSIONS)) {
    expect(permissionCallName("direct", permission)).toBe(
      BARE_TOOL_NAMES[key as keyof typeof MAKINA_PERMISSIONS],
    )
    expect(permissionCallName("code-mode", permission)).toBe(permission)
  }
})

test("the implementation step is the slash command on Code Mode and the core tool on a direct host", () => {
  expect(implementInvocation("code-mode")).toBe("/makina-implement")
  expect(implementInvocation("code-mode", "0001-add-math-module")).toBe(
    "/makina-implement 0001-add-math-module",
  )
  expect(implementInvocation("direct")).toBe("the implement tool")
  expect(implementInvocation("direct", "0001-add-math-module")).toBe(
    "the implement tool with plan 0001-add-math-module",
  )
})

test("the implementation tool's call name is the one derived from its permission on every host", () => {
  expect(permissionCallName("direct", MAKINA_PERMISSIONS.implement)).toBe("implement")
  expect(permissionCallName("code-mode", MAKINA_PERMISSIONS.implement)).toBe("makina_implement")
})
