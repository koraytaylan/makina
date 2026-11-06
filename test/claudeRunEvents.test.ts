import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readableEvent } from "../src/claude/runEvents.ts"

test("the ring keeps what a person reads: no session id, role end, stage line, no-op gate or reply", () => {
  expect(readableEvent(`Developer: 0101-a started on model (${randomUUID()})`)).toBe(
    "Developer: 0101-a started on model",
  )
  expect(readableEvent("A role finished.")).toBeUndefined()
  expect(readableEvent("Task roman: develop.")).toBeUndefined()
  expect(
    readableEvent("Integration gates 1/11 — true (0s elapsed · estimating remaining)."),
  ).toBeUndefined()
  expect(readableEvent('{"verdict":"ACCEPT"}')).toBeUndefined()
  expect(readableEvent("Task roman landed as 41eb56c7c1.")).toBe("Task roman landed as 41eb56c7c1.")
})
