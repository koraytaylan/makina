import { expect, test } from "bun:test"
import { checkInit } from "../src/claude/roleProcessInit.ts"
import type { RoleInitLine } from "../src/claude/roleStream.ts"
import { partialSession } from "./claudeRoleHarness.ts"

test("an init that arrives before its role was started fails the session and validates no turn", () => {
  const session = partialSession({ spec: undefined, flags: undefined })
  checkInit(session, {} as RoleInitLine)
  expect(session.failure).toBe("role init arrived before its role was started")
  expect(session.pendingTurn).toBeUndefined()
})
