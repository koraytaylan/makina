import { expect, test } from "bun:test"
import {
  bareToolName,
  implementInvocation,
  implementToolCallName,
  MAKINA_PERMISSIONS,
  toolCallName,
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
  expect(toolCallName("direct", implement)).toBe("implement")
  expect(toolCallName("code-mode", implement)).toBe("makina_implement")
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
  expect(implementToolCallName("direct")).toBe("implement")
  expect(implementToolCallName("code-mode")).toBe("makina_implement")
})
