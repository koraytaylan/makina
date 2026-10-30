import { expect, test } from "bun:test"
import { sendTurn } from "../src/claude/roleProcessTurns.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { partialSession, SESSION_ID } from "./claudeRoleHarness.ts"

const ADMISSION = "msg_1"
/** A deadline no test reaches unless it means to. */
const UNREACHED_DEADLINE_MS = 60_000
/** The deadline a stalled write must be refused at. */
const STALLED_DEADLINE_MS = 20
const ABANDONED = asRefusal("role turn write was abandoned before the process confirmed it")

/** A stdin whose write never calls back, as a child that stopped reading with its pipe full. */
function stalledStdin() {
  return { destroyed: false, writableEnded: false, write: () => false }
}

/** A stdin whose write confirms at once. */
function drainingStdin() {
  return {
    destroyed: false,
    writableEnded: false,
    write: (_line: string, done: (error?: Error | null) => void) => {
      done(null)
      return true
    },
  }
}

/** A started session over the given stdin, with no turn in flight. */
function liveSession(stdin: unknown) {
  return partialSession({
    spec: { sessionId: SESSION_ID },
    child: { stdin },
    events: [],
    turns: new Map(),
    pendingTurn: undefined,
  })
}

test("a confirmed turn write keeps its turn in flight until the turn settles", async () => {
  const session = liveSession(drainingStdin())
  await sendTurn(
    session,
    { admissionId: ADMISSION, text: "hello" },
    new AbortController().signal,
    UNREACHED_DEADLINE_MS,
  )
  expect(session.turns.has(ADMISSION)).toBe(true)
  expect(session.pendingTurn?.admissionId).toBe(ADMISSION)
  expect(session.failure).toBeUndefined()
})

test("a turn write that never drains is bounded by its deadline, releases the turn and fails the process closed", async () => {
  const session = liveSession(stalledStdin())
  await expect(
    sendTurn(
      session,
      { admissionId: ADMISSION, text: "hello" },
      new AbortController().signal,
      STALLED_DEADLINE_MS,
    ),
  ).rejects.toThrow(asRefusal(`role turn write timed out after ${STALLED_DEADLINE_MS} ms`))
  expect(session.turns.size).toBe(0)
  expect(session.pendingTurn).toBeUndefined()
  expect(session.failure).toBe(ABANDONED)
})

test("a turn write that never drains is cancelled by the caller's abort, releases the turn and fails the process closed", async () => {
  const session = liveSession(stalledStdin())
  const abort = new AbortController()
  const reason = new Error("cancelled by the caller")
  const pending = sendTurn(
    session,
    { admissionId: ADMISSION, text: "hello" },
    abort.signal,
    UNREACHED_DEADLINE_MS,
  )
  abort.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(session.turns.size).toBe(0)
  expect(session.pendingTurn).toBeUndefined()
  expect(session.failure).toBe(ABANDONED)
})

test("a turn whose signal is already aborted is refused before anything is reserved or written", async () => {
  let writes = 0
  const session = liveSession({
    destroyed: false,
    writableEnded: false,
    write: () => {
      writes += 1
      return true
    },
  })
  const abort = new AbortController()
  const reason = new Error("aborted before the write")
  abort.abort(reason)
  await expect(
    sendTurn(
      session,
      { admissionId: ADMISSION, text: "hello" },
      abort.signal,
      UNREACHED_DEADLINE_MS,
    ),
  ).rejects.toBe(reason)
  expect(writes).toBe(0)
  expect(session.turns.size).toBe(0)
  expect(session.pendingTurn).toBeUndefined()
  expect(session.failure).toBeUndefined()
})

test("a turn refused by a closed stdin releases the turn and leaves the process usable", async () => {
  const session = liveSession({ destroyed: true, writableEnded: false, write: () => false })
  await expect(
    sendTurn(
      session,
      { admissionId: ADMISSION, text: "hello" },
      new AbortController().signal,
      UNREACHED_DEADLINE_MS,
    ),
  ).rejects.toThrow(asRefusal("role stdin is closed"))
  expect(session.turns.size).toBe(0)
  expect(session.pendingTurn).toBeUndefined()
  expect(session.failure).toBeUndefined()
})
