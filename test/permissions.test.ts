import { expect, test } from "bun:test"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"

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
