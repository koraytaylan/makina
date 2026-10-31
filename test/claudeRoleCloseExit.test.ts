import { expect, test } from "bun:test"
import type { ExitEvent } from "../src/claude/roleContract.ts"
import { closeSession } from "../src/claude/roleProcessTurns.ts"
import { TERMINATE_GRACE_MS } from "../src/claude/roleSession.ts"
import { partialSession } from "./claudeRoleHarness.ts"
import { within } from "./timing.ts"

const CLOSE_GRACE_MS = 15
const EXIT_RECORDED_MS = 5
const EXIT_SETTLED_MS = 40
const LEADER_PID = 4242
/** Headroom past the SIGTERM grace for the close and the test's own timeout. */
const GRACE_HEADROOM_MS = 10_000
/** Bound for a close that waits out the whole SIGTERM grace before its exit settles, and the test's own timeout. */
const SIGTERM_GRACE_TEST_MS = TERMINATE_GRACE_MS + GRACE_HEADROOM_MS
/** How long after SIGTERM the leader's exit is recorded, inside the grace. */
const EXIT_AFTER_SIGTERM_MS = 5
/** How long past the grace the exit settles, so the close waits in the grace branch first. */
const SETTLE_AFTER_GRACE_MS = 20

test("a close whose exit was recorded during its grace signals no pid, since the leader is already reaped", async () => {
  const signals: string[] = []
  let resolveExited: (value: ExitEvent) => void = () => undefined
  const exited = new Promise<ExitEvent>((resolve) => {
    resolveExited = resolve
  })
  const session = partialSession({
    child: { pid: LEADER_PID, stdin: { end: () => undefined } },
    exited,
    resolveExited,
    signalGroup: (_pid: number, signal: string) => {
      signals.push(signal)
    },
  })
  const exit: ExitEvent = { kind: "exit", code: 0, signal: null }
  // The leader exits and is reaped inside the grace; its stdio drains only after the grace has run out.
  setTimeout(() => {
    session.exitRecord = exit
  }, EXIT_RECORDED_MS)
  setTimeout(() => resolveExited(exit), EXIT_SETTLED_MS)

  await within(closeSession(session, CLOSE_GRACE_MS), "close")

  expect(signals).toEqual([])
  expect(session.failure).toBeUndefined()
})

test(
  "a close whose exit is recorded during the SIGTERM grace sends no SIGKILL to the reaped leader",
  async () => {
    const signals: string[] = []
    let resolveExited: (value: ExitEvent) => void = () => undefined
    const exited = new Promise<ExitEvent>((resolve) => {
      resolveExited = resolve
    })
    const exit: ExitEvent = { kind: "exit", code: null, signal: "SIGTERM" }
    const session = partialSession({
      child: { pid: LEADER_PID, stdin: { end: () => undefined } },
      exited,
      resolveExited,
      signalGroup: (_pid: number, signal: string) => {
        signals.push(signal)
        if (signal === "SIGTERM") {
          // The leader answers SIGTERM by exiting; it is reaped, but its stdio settles only after the grace.
          setTimeout(() => {
            session.exitRecord = exit
          }, EXIT_AFTER_SIGTERM_MS)
          setTimeout(() => resolveExited(exit), TERMINATE_GRACE_MS + SETTLE_AFTER_GRACE_MS)
        }
      },
    })

    await within(closeSession(session, CLOSE_GRACE_MS), "close", SIGTERM_GRACE_TEST_MS)

    expect(signals).toEqual(["SIGTERM"])
    expect(session.failure).toBeUndefined()
  },
  SIGTERM_GRACE_TEST_MS,
)
