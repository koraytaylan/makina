/** A turn admitted while a slow supervisor restart runs: its interrupt, clear and removal never wait it out. */
import { afterEach, expect, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { RoleSpec } from "../src/roleContract.ts"
import { failureOf } from "./claudeRoleLifecycleFixtures.ts"
import { turn, unbindHarnessRuntime } from "./claudeSessionApiHarness.ts"
import {
  gateStart,
  POLL,
  restartingRole,
  slowRole,
  WINDOW_MS,
  windowedRole,
} from "./claudeSessionApiSlowStartHarness.ts"

const scratch = scratchDirectories("claude-session-slow-restart-")
/** How long a teardown that must not wait out the restart may take here: well below the close grace. */
const PROMPT_BOUND_MS = 1000
/** How many admission windows the interrupt of the failed-start test waits, so it lands after the admission. */
const WINDOWS_PAST_ADMISSION = 3

afterEach(unbindHarnessRuntime)

test("an interrupt during a slow restart returns at once, its turn reports as interrupted, and a clear then closes without waiting", async () => {
  const { api, sessionId, open } = await restartingRole(scratch)
  await within(
    api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false }) ?? Promise.resolve(),
    "interrupt during a slow restart",
    PROMPT_BOUND_MS,
  )
  expect(await failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))).toBeInstanceOf(
    SessionInterruptedError,
  )
  // The core interrupts again once the wait reports the interrupt; the restart has not started, so it has no turn.
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  await within(
    api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve(),
    "clear after an interrupted slow restart",
    PROMPT_BOUND_MS,
  )
  open()
})

test("removing a role during a slow restart settles without waiting it out", async () => {
  const { h, api, sessionId, open } = await restartingRole(scratch)
  await within(
    api.remove({ [SESSION_ID_FIELD]: sessionId }),
    "removal during a slow restart",
    PROMPT_BOUND_MS,
  )
  expect(h.unregistered).toContain(sessionId)
  open()
})

test("a failed start no wait read never fails the next turn sent to the live process", async () => {
  const { h, api, sessionId } = await windowedRole(scratch)
  const supervisor = h.runtime.roles as {
    start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  }
  const start = supervisor.start.bind(supervisor)
  // The interrupt lands after the process started and before the turn is sent, so the process stays live while the
  // turn's start fails; the core then abandons that turn without waiting on it.
  let interrupted: Promise<unknown> | undefined
  supervisor.start = async (spec, signal) => {
    await start(spec, signal)
    // Past the admission window, so the admission has returned and only a wait could read the failure.
    await delay(WINDOW_MS * WINDOWS_PAST_ADMISSION)
    interrupted = api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
    await interrupted
  }
  expect(await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "first", id: "msg_1" })).toEqual({
    id: "msg_1",
  })
  expect(await pollUntil(() => h.processes[0]?.started.length === 1, POLL)).toBe(true)
  expect(await pollUntil(() => interrupted !== undefined, POLL)).toBe(true)
  await interrupted
  supervisor.start = start
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  expect(await pollUntil(() => (h.processes[0]?.sent.length ?? 0) === 1, POLL)).toBe(true)
  h.processes[0]?.emit(turn("msg_2"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
})

test("a clear issued during a slow start proceeds once the start fails inside the grace", async () => {
  const { api, sessionId, fail } = await slowRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const clearing = api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId }) ?? Promise.resolve()
  await delay(WINDOW_MS)
  fail(new Error("refused: role process exited before its identity was recorded"))
  await expect(
    within(clearing, "clear after the start failed", PROMPT_BOUND_MS),
  ).resolves.toBeUndefined()
})

test("a turn prompted right after an idle exit, before the restart launches, is cancelled by an interrupt and a removal without waiting out the restart", async () => {
  const { h, api, sessionId } = await windowedRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "first", id: "msg_1" })
  h.processes[0]?.emit(turn("msg_1"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const { open } = gateStart(h)
  // The exit is signalled but not yet finished, so the supervisor has not launched its restart: the turn waits on
  // the exit, then on the restart.
  h.processes[0]?.signalExit(1)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  await within(
    api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false }) ?? Promise.resolve(),
    "interrupt during a restart launched after the prompt",
    PROMPT_BOUND_MS,
  )
  expect(await failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId }))).toBeInstanceOf(
    SessionInterruptedError,
  )
  h.processes[0]?.finishExit()
  await within(
    api.remove({ [SESSION_ID_FIELD]: sessionId }),
    "removal during that restart",
    PROMPT_BOUND_MS,
  )
  open()
})

test("an interrupt after an exit finished, while the turn waits on the slow restart that followed, returns at once", async () => {
  const { h, api, sessionId } = await windowedRole(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "first", id: "msg_1" })
  h.processes[0]?.emit(turn("msg_1"))
  await api.wait({ [SESSION_ID_FIELD]: sessionId })
  const { open } = gateStart(h)
  h.processes[0]?.signalExit(1)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "second", id: "msg_2" })
  // The exit finishes and the supervisor launches its slow restart, which the turn now waits on.
  h.processes[0]?.finishExit()
  expect(await pollUntil(() => h.processes.length === 2, POLL)).toBe(true)
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(
    await within(
      failureOf(api.wait({ [SESSION_ID_FIELD]: sessionId })),
      "interrupted wait",
      PROMPT_BOUND_MS,
    ),
  ).toBeInstanceOf(SessionInterruptedError)
  open()
})

test("an interrupt while a started process is being sent its turn interrupts the process, never kills it", async () => {
  const { h, api, sessionId } = await windowedRole(scratch)
  const { open } = gateStart(h)
  await api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
  const [fake] = h.processes
  if (fake === undefined) {
    throw new Error("no process started")
  }
  fake.stallSends = true
  open()
  expect(await pollUntil(() => fake.sendSignals.length === 1, POLL)).toBe(true)
  await api.interrupt?.({ [SESSION_ID_FIELD]: sessionId, resume: false })
  expect(fake.interruptCalls).toBe(1)
  expect(fake.exiting()).toBe(false)
  expect(h.processes).toHaveLength(1)
})
