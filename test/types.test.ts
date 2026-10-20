import { expect, test } from "bun:test"
import { IMPLEMENTATION_ROLES, isImplementationRole, isTaskKind, TASK_KINDS } from "../src/types.ts"

test("task kind and implementation role guards accept exactly their tuples", () => {
  expect(TASK_KINDS.every(isTaskKind)).toBe(true)
  expect(IMPLEMENTATION_ROLES.every(isImplementationRole)).toBe(true)
  for (const value of ["Task", "developer", "", undefined, null, 1, ["task"]]) {
    expect(isTaskKind(value)).toBe(false)
  }
  for (const value of ["Architect", "reviewer", "task", "", undefined, null, 1, ["developer"]]) {
    expect(isImplementationRole(value)).toBe(false)
  }
})
