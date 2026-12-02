import { expect, test } from "bun:test"
import { errorMessage } from "@makina/core/errorMessage.ts"
import {
  finishAfterTurn,
  isRecoverableRoleSession,
  settled,
} from "@makina/core/factoryRoleSessions.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import { finishDeps } from "./factoryContextSupport.ts"

test("settled captures a value, and a rejection as data even when the rejection is undefined", async () => {
  expect(await settled(Promise.resolve("ready"))).toEqual({ value: "ready" })
  const rejected = await settled(Promise.reject(undefined))
  expect("error" in rejected).toBe(true)
  expect("value" in rejected).toBe(false)
})

test("a confirmed finish after a turn leaves the turn's outcome to its caller", async () => {
  const { deps, untracked } = finishDeps(true)
  await finishAfterTurn(deps, "parent", "role", { error: new Error("turn failed") })
  await finishAfterTurn(deps, "parent", "role", { value: "report" })
  expect(untracked).toEqual(["role", "role"])
})

test("an unconfirmed finish after a successful turn rethrows the cleanup failure and stays tracked", async () => {
  const { deps, untracked } = finishDeps(false)
  const failure = await finishAfterTurn(deps, "parent", "role", { value: "report" }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).not.toBeInstanceOf(AggregateError)
  expect(errorMessage(failure)).toContain("host interrupt rejected")
  // A session whose finish is unconfirmed may still run, so a later stop must still interrupt it.
  expect(untracked).toEqual([])
})

test("an unconfirmed finish after a failed turn names both causes without a recoverable cause", async () => {
  const { deps } = finishDeps(false)
  const turnError = new SessionLostError("role session vanished")
  const failure = await finishAfterTurn(deps, "parent", "role", { error: turnError }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.errors[0]).toBe(turnError)
  expect(errorMessage(aggregate.errors[1])).toContain("host interrupt rejected")
  expect(aggregate.message).toStartWith("role session vanished\nRole cleanup also failed: ")
  expect(aggregate.message).toContain("host interrupt rejected")
  expect(aggregate.cause).toBeUndefined()
  expect(isRecoverableRoleSession(aggregate)).toBe(false)
})
