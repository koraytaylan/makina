/** A role whose process starts slower than the admission window: its turn is admitted while it starts. */
import { afterEach, expect, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import { TURN_INTERRUPTED_MESSAGE } from "@makina/core/sessions.ts"
import { SessionUndeliveredError } from "@makina/core/sessionUndeliveredError.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { RoleSpec } from "../src/roleContract.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import {
  assistant,
  CLEAR_TEST_TIMEOUT_MS,
  failureTextOf,
  turn,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import {
  exitedRole,
  POLL,
  slowRole,
  WINDOW_MS,
  windowedRole,
} from "./claudeSessionApiSlowStartHarness.ts"

const scratch = scratchDirectories("claude-session-slow-start-")
/**
 * How long the admission may take here: the gated restart opens only after it returns, so an admission that waited
 * for the restart would never return, and the bound stays below the test's own limit so it names that failure.
 */
const ADMISSION_BOUND_MS = 3000
/** How many admission windows a failure waits, so it lands after the admission returned. */
const WINDOWS_PAST_ADMISSION = 3

afterEach(unbindHarnessRuntime)

test("a start slower than the admission window is admitted at once, and its wait covers the start and the turn", async () => {
  const { h, api, sessionId, open } = await slowRole(scratch)
  expect(await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })).toEqual({
    id: "msg_1",
  })
  expect(await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })).toEqual({
    id: "msg_1",
  })
  expect(
    await failureTextOf(api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "x", id: "msg_2" })),
  ).toContain("still running a turn")
  const waiting = api.wait({ [SESSION_ID_FIELD]: sessionId })
  open()
  expect(await pollUntil(() => (h.processes[0]?.sent.length ?? 0) === 1, POLL)).toBe(true)
  h.processes[0]?.emit(turn("msg_1"))
  await waiting
  const messages = await api.context({ [SESSION_ID_FIELD]: sessionId })
  expect(messages[0]).toMatchObject({ type: "user", id: "msg_1", text: "go" })
})

test("a slow start that fails reports an undelivered turn naming its cause, and admitting the turn again starts again", async () => {
  const { h, api, sessionId, fail } = await slowRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const waiting = failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))
  fail(new Error("refused: role process exited before its identity was recorded"))
  const error = await waiting
  expect(error).toBeInstanceOf(SessionUndeliveredError)
  expect(errorMessage(error)).toBe("refused: role process exited before its identity was recorded")
  // The wait consumed the failure, so the role is idle: a second wait reports nothing.
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  expect(await pollUntil(() => (h.processes[1]?.sent.length ?? 0) === 1, POLL)).toBe(true)
})

test("the core admits a turn whose slow start crashed again, so the turn completes on a fresh start", async () => {
  const { h, api, sessionId, fail } = await slowRole(scratch)
  const reply = promptAndExtract(api, sessionId, "go", {
    retries: 3,
    backoffMs: 0,
  })
  expect(await pollUntil(() => h.processes.length === 1, POLL)).toBe(true)
  // Past the admission window, so the admission has returned and only the turn's wait meets the failure.
  await delay(WINDOW_MS * WINDOWS_PAST_ADMISSION)
  fail(new Error("refused: role process exited before its identity was recorded"))
  expect(await pollUntil(() => (h.processes[1]?.sent.length ?? 0) === 1, POLL)).toBe(true)
  const admissionId = h.processes[1]?.sent[0]?.admissionId ?? ""
  h.processes[1]?.emit(assistant("m1", "done"))
  h.processes[1]?.emit(turn(admissionId))
  expect(await reply).toBe("done")
})

test("an interrupt of a slow start cancels it, and its wait reports an interrupted turn", async () => {
  const { api, sessionId } = await slowRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  const error = await api.wait({ [SESSION_ID_FIELD]: sessionId }).then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(SessionInterruptedError)
  expect(errorMessage(error)).toBe(TURN_INTERRUPTED_MESSAGE)
})

test("removing a role whose start is slow cancels the start and forgets the role", async () => {
  const { h, api, sessionId } = await slowRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(h.unregistered).toContain(sessionId)
})

test("a prompt after an idle exit is admitted inside the window while a slow restart runs, and its wait covers the restart", async () => {
  const { h, api, sessionId, open } = await exitedRole(scratch)
  expect(
    await within(
      api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" }),
      "admission during a slow restart",
      ADMISSION_BOUND_MS,
    ),
  ).toEqual({ id: "msg_2" })
  const waiting = api.wait({ [SESSION_ID_FIELD]: sessionId })
  open()
  expect(await pollUntil(() => (h.processes[1]?.sent.length ?? 0) === 1, POLL)).toBe(true)
  h.processes[1]?.emit(turn("msg_2"))
  await waiting
})

test("a wait whose own request expires during a slow start keeps the start, and the renewed wait covers it", async () => {
  const { h, api, sessionId, open } = await slowRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  await expect(
    api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal: AbortSignal.timeout(WINDOW_MS) }),
  ).rejects.toBeDefined()
  let settled = false
  const renewed = api.wait({ [SESSION_ID_FIELD]: sessionId }).finally(() => {
    settled = true
  })
  open()
  expect(await pollUntil(() => (h.processes[0]?.sent.length ?? 0) === 1, POLL)).toBe(true)
  // The renewed wait still covers the start's turn, so it is open until that turn's event arrives.
  expect(settled).toBe(false)
  h.processes[0]?.emit(turn("msg_1"))
  await renewed
})

test(
  "clearing the environment while a start is still running is refused after the grace, and keeps the start",
  async () => {
    const { h, api, sessionId, open } = await slowRole(scratch)
    await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
    expect(
      errorMessage(
        await failureOf(
          api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
          CLEAR_TEST_TIMEOUT_MS,
        ),
      ),
    ).toBe(
      "refused: a role session is still running its turn; interrupt it before clearing its environment",
    )
    const waiting = api.wait({ [SESSION_ID_FIELD]: sessionId })
    open()
    expect(await pollUntil(() => (h.processes[0]?.sent.length ?? 0) === 1, POLL)).toBe(true)
    h.processes[0]?.emit(turn("msg_1"))
    await waiting
  },
  CLEAR_TEST_TIMEOUT_MS,
)

test("a removal that lands before the start reaches the supervisor cancels it, so no process starts", async () => {
  const { h, api, sessionId } = await windowedRole(scratch)
  let reachSupervisor: () => void = () => undefined
  const reached = new Promise<void>((resolve) => {
    reachSupervisor = resolve
  })
  const supervisor = h.runtime.roles as {
    start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  }
  const start = supervisor.start.bind(supervisor)
  let startSignal: AbortSignal | undefined
  let startSettled = false
  supervisor.start = async (spec, signal) => {
    startSignal = signal
    await reached
    try {
      return await start(spec, signal)
    } finally {
      startSettled = true
    }
  }
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const removing = api.remove({ [SESSION_ID_FIELD]: sessionId })
  expect(await pollUntil(() => startSignal?.aborted === true, POLL)).toBe(true)
  reachSupervisor()
  await removing
  // The removal settles only after the start it cancelled, so nothing it started outlives the removed role.
  expect(startSettled).toBe(true)
  expect(h.processes.flatMap((process) => process.started)).toEqual([])
})
