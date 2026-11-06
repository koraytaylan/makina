import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readableSummary } from "../src/claude/mainSessionDelivery.ts"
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

test("a report reads as its outcome, with no heading, repeated product name or spelled plural", () => {
  const report =
    "Makina factory report for docs/plans/0001-a:\ncompleted: plan 0001-a — 3/3 task(s) landed, integration review closed after 1 round(s)"
  expect(readableSummary(report)).toBe(
    "completed: plan 0001-a — 3/3 tasks landed, integration review closed after 1 round",
  )
  expect(readableSummary("Makina repair failed: task(s) a did not complete")).toBe(
    "repair failed: tasks a did not complete",
  )
})
