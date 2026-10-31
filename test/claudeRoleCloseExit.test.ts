import { expect, test } from "bun:test"
import type { ExitEvent } from "../src/claude/roleContract.ts"
import { closeSession } from "../src/claude/roleProcessTurns.ts"
import { partialSession } from "./claudeRoleHarness.ts"
import { within } from "./timing.ts"

const CLOSE_GRACE_MS = 15
const EXIT_RECORDED_MS = 5
const EXIT_SETTLED_MS = 40
const LEADER_PID = 4242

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
