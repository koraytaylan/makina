import { expect, test } from "bun:test"
import { MAX_ABANDONED_CONTROL_REQUESTS, sendControl } from "../src/claude/roleSession.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { partialSession } from "./claudeRoleHarness.ts"

const INTERRUPT = { subtype: "interrupt" }

/** A deadline long enough that no refused write ever reaches it. */
const REFUSED_DEADLINE_MS = 1000

/** A session whose child carries the given stdin, with no control request in flight. */
function sessionWithStdin(stdin: unknown) {
  return partialSession({ child: { stdin } })
}

test("refused control writes are never recorded as abandoned, so they never reach the bound", async () => {
  const session = sessionWithStdin(undefined)
  const attempts = Array.from({ length: MAX_ABANDONED_CONTROL_REQUESTS + 1 }, (_, index) => index)
  await forEachSequentially(attempts, async () => {
    await expect(sendControl(session, INTERRUPT, undefined, REFUSED_DEADLINE_MS)).rejects.toThrow(
      "role stdin is closed",
    )
  })
  expect(session.abandoned.size).toBe(0)
  expect(session.controls.size).toBe(0)
  expect(session.failure).toBeUndefined()
})

test("a control request that was written and then gave up is remembered as abandoned", async () => {
  const stdin = {
    destroyed: false,
    writableEnded: false,
    write: (_line: string, done: (error?: Error | null) => void) => {
      done(null)
      return true
    },
  }
  const session = sessionWithStdin(stdin)
  await expect(sendControl(session, INTERRUPT, undefined, 1)).rejects.toThrow("timed out")
  expect(session.abandoned.size).toBe(1)
  expect(session.failure).toBeUndefined()
})

/** A stdin whose writes never call back, as a child that stopped reading with its pipe full. */
function stalledStdin() {
  return {
    destroyed: false,
    writableEnded: false,
    write: () => false,
  }
}

/** The deadline a stalled write must be refused at. */
const STALLED_DEADLINE_MS = 20

test("a control write that never drains is bounded by the timeout and no longer pending", async () => {
  const session = sessionWithStdin(stalledStdin())
  await expect(sendControl(session, INTERRUPT, undefined, STALLED_DEADLINE_MS)).rejects.toThrow(
    `role control request timed out after ${STALLED_DEADLINE_MS} ms`,
  )
  expect(session.controls.size).toBe(0)
  expect(session.abandoned.size).toBe(1)
  expect(session.failure).toBeUndefined()
})

test("a control write that never drains is cancelled by the caller's abort", async () => {
  const session = sessionWithStdin(stalledStdin())
  const abort = new AbortController()
  const pending = sendControl(session, INTERRUPT, abort.signal, REFUSED_DEADLINE_MS)
  abort.abort(new Error("cancelled by the caller"))
  await expect(pending).rejects.toThrow("cancelled by the caller")
  expect(session.controls.size).toBe(0)
  expect(session.abandoned.size).toBe(1)
})
