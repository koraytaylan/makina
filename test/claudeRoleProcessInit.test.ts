import { expect, test } from "bun:test"
import { checkInit } from "../src/claude/roleProcessInit.ts"
import type { Session } from "../src/claude/roleSession.ts"
import type { RoleInitLine } from "../src/claude/roleStream.ts"

test("an init that arrives before its role was started fails the session and validates no turn", () => {
  const session = {
    spec: undefined,
    flags: undefined,
    failure: undefined,
    child: undefined,
    pendingTurn: undefined,
  } as unknown as Session
  checkInit(session, {} as RoleInitLine)
  expect(session.failure).toBe("role init arrived before its role was started")
  expect(session.pendingTurn).toBeUndefined()
})
