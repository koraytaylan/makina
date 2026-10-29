import { expect, test } from "bun:test"
import { bareToolName, MAKINA_PERMISSIONS, toolCallName } from "../src/permissions.ts"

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

test("a host names a core tool by its bare name when it calls tools directly, and as a Code Mode member otherwise", () => {
  const implement = bareToolName(MAKINA_PERMISSIONS.implement)
  expect(implement).toBe("implement")
  expect(toolCallName("direct", implement)).toBe("implement")
  expect(toolCallName("code-mode", implement)).toBe("tools.makina.implement")
})
