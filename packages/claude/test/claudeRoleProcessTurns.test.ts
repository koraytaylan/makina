import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { ROLE_SESSION_ID_REFUSAL } from "../src/roleContract.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { PID_RECORD_FILE, reapRecordedRoleProcess } from "../src/roleProcessRegistry.ts"
import { MAX_ROLE_PROCESS_EVENTS, MAX_TERMINAL_EVENTS_PAST_BOUND } from "../src/roleSession.ts"
import { ROLE_CLOSE_GRACE_MS } from "../src/sessionRoleProcess.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  CLOSE_GRACE_MS,
  COMPACT_PRE_TOKENS,
  closeStartedRoles,
  ESCALATION_TEST_TIMEOUT_MS,
  exitOf,
  FLOOD_TEST_TIMEOUT_MS,
  INTERRUPT_GRACE_MS,
  launchRecord,
  NO_SIGNAL,
  runTurn,
  SHORT_GRACE_MS,
  startRejection,
  startStub,
  treeSnapshot,
  turnEventsOf,
  undeliverableGroupSignal,
} from "./claudeRoleProcessHarness.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_MODE, STUB_RECORD } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-role-process-")
afterEach(closeStartedRoles)

/** How long the silent start waits for its pid record: 10 ms a poll, so ten seconds for the start checks and spawn. */
const STARTED_POLLS = { attempts: 1000, intervalMs: 10 }

test("close on an idle role ends the process on stdin close with exit code 0", async () => {
  const { role } = await startStub(scratch)
  await within(role.close(ROLE_CLOSE_GRACE_MS), "close")
  expect(await exitOf(role)).toEqual({ kind: "exit", code: 0, signal: null })
})

test("close interrupts a running turn and then ends the process", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "task", NO_SIGNAL), "send")
  await within(role.close(INTERRUPT_GRACE_MS), "close")
  expect(turnEventsOf(role)[0]?.outcome).toBe("interrupted")
  expect((await exitOf(role)).kind).toBe("exit")
})

test("close terminates with SIGTERM when the process ignores stdin close", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "ignore-close" })
  await within(role.close(SHORT_GRACE_MS), "close")
  expect(await exitOf(role)).toEqual({ kind: "exit", code: null, signal: "SIGTERM" })
})

test(
  "a role process that records more events than its bound fails closed",
  async () => {
    const { role } = await startStub(scratch, { [STUB_MODE]: "event-flood" })
    await within(role.send("admission-1", "flood", NO_SIGNAL), "send", FLOOD_TEST_TIMEOUT_MS)
    const turn = await within(
      role.awaitTurn("admission-1", NO_SIGNAL),
      "turn",
      FLOOD_TEST_TIMEOUT_MS,
    )
    expect(turn.outcome).toBe("failed")
    expect(role.events().length).toBeLessThanOrEqual(
      MAX_ROLE_PROCESS_EVENTS + MAX_TERMINAL_EVENTS_PAST_BOUND,
    )
    // The terminal events past the bound still record, so the process reads as exited and its turn as settled.
    expect(role.events().some((event) => event.kind === "exit")).toBe(true)
  },
  FLOOD_TEST_TIMEOUT_MS,
)

test(
  "a turn lost to an exit that fills the event bound settles as lost to that exit, not as a bound failure",
  async () => {
    const { role } = await startStub(scratch, { [STUB_MODE]: "flood-exit" })
    await within(role.send("admission-1", "task", NO_SIGNAL), "send", FLOOD_TEST_TIMEOUT_MS)
    const turn = await within(
      role.awaitTurn("admission-1", NO_SIGNAL),
      "turn",
      FLOOD_TEST_TIMEOUT_MS,
    )
    // The turn takes the one slot past the bound, so the exit still records and the turn names the exit.
    expect(turn).toMatchObject({ outcome: "failed", lostToExit: true })
    expect(turn.error).not.toContain("recorded more than")
    expect(role.events().some((event) => event.kind === "exit")).toBe(true)
    expect(role.events().length).toBeLessThanOrEqual(
      MAX_ROLE_PROCESS_EVENTS + MAX_TERMINAL_EVENTS_PAST_BOUND,
    )
  },
  FLOOD_TEST_TIMEOUT_MS,
)

test(
  "a role process whose turn settlements pass its event bound fails closed",
  async () => {
    const { role } = await startStub(scratch, { [STUB_MODE]: "turn-flood" })
    expect((await runTurn(role, "admission-1", "fill")).outcome).not.toBe("failed")
    // The first settlement past the bound records; the next one is refused and fails the process.
    expect((await runTurn(role, "admission-2", "over")).outcome).toBe("failed")
    expect(role.events().length).toBeLessThanOrEqual(
      MAX_ROLE_PROCESS_EVENTS + MAX_TERMINAL_EVENTS_PAST_BOUND,
    )
    expect(await exitOf(role)).toMatchObject({ kind: "exit" })
    await expect(role.send("admission-3", "late", NO_SIGNAL)).rejects.toThrow("no longer running")
  },
  FLOOD_TEST_TIMEOUT_MS,
)

test(
  "close escalates to SIGKILL when the process ignores SIGTERM and stdin close",
  async () => {
    const { role } = await startStub(scratch, { [STUB_MODE]: "ignore-term" })
    await within(role.close(SHORT_GRACE_MS), "close", ESCALATION_TEST_TIMEOUT_MS)
    expect(await exitOf(role)).toEqual({ kind: "exit", code: null, signal: "SIGKILL" })
  },
  ESCALATION_TEST_TIMEOUT_MS,
)

test(
  "a close whose SIGKILL cannot be delivered is refused, and the failure is named",
  async () => {
    const root = await realpath(await scratch())
    const executable = await writeClaudeLauncher(root)
    const recordPath = join(root, "launch.json")
    const spec = stubSpec(root, randomUUID(), {
      env: {
        [TMP_VARIABLE]: join(root, "tmp"),
        [STUB_MODE]: "ignore-term",
        [STUB_RECORD]: recordPath,
      },
    })
    const role = createRoleProcessFactory(
      () => stubFlags(),
      undeliverableGroupSignal("SIGKILL"),
    )(executable)
    // Started outside startRole: this role's exit reports the undeliverable SIGKILL, so the suite's close must not see it.
    await within(role.start(spec, NO_SIGNAL), "start")
    const { pid } = await launchRecord(recordPath)
    try {
      await expect(role.close(SHORT_GRACE_MS)).rejects.toThrow(
        `role process ${pid} did not exit after SIGKILL: EPERM: injected`,
      )
    } finally {
      // The injected signaller never delivered SIGKILL, so the test reaps the group itself and its kept record.
      process.kill(-pid, "SIGKILL")
      await role.exited.catch(() => undefined)
      await reapRecordedRoleProcess(spec.stateDir)
    }
  },
  ESCALATION_TEST_TIMEOUT_MS,
)

test("a manual compaction is recorded from compact_boundary with its pre-compaction size", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "compact" })
  await runTurn(role, "admission-1", "compact")
  expect(role.events()).toContainEqual({
    kind: "compaction",
    eventId: "11111111-2222-4333-8444-555555555555",
    trigger: "manual",
    preTokens: COMPACT_PRE_TOKENS,
  })
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("awaitTurn rejects on its own signal and the turn keeps running", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "task", NO_SIGNAL), "send")
  const controller = new AbortController()
  const waiting = role.awaitTurn("admission-1", controller.signal)
  controller.abort(new Error("stop waiting"))
  await expect(within(waiting, "aborted wait")).rejects.toThrow("stop waiting")
  expect(turnEventsOf(role)).toEqual([])
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a second send while the first turn is still being recorded is refused and the first turn runs alone", async () => {
  const { role } = await startStub(scratch)
  const first = role.send("admission-a", "task", NO_SIGNAL)
  const second = role.send("admission-b", "task", NO_SIGNAL)
  await expect(second).rejects.toThrow("a turn is already in flight; one turn runs at a time")
  await within(first, "first send")
  const turn = await within(role.awaitTurn("admission-a", NO_SIGNAL), "turn a")
  expect(turn.outcome).toBe("succeeded")
  expect(turnEventsOf(role).map((event) => event.admissionId)).toEqual(["admission-a"])
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a turn interrupted after Claude answers it leaves the state directory's record naming only the session", async () => {
  const { spec, role } = await startStub(scratch)
  const sent = role.send("admission-a", "task", NO_SIGNAL)
  const interrupted = role.interrupt(NO_SIGNAL)
  await within(sent, "send")
  await within(interrupted, "interrupt")
  const turn = await within(role.awaitTurn("admission-a", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect(JSON.parse(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8"))).toEqual({
    sessionId: spec.sessionId,
  })
})

test("a start aborted before the spawn spawns nothing and writes nothing", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID)
  const controller = new AbortController()
  controller.abort()
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await expect(role.start(spec, controller.signal)).rejects.toThrow(
    "refused: role start was aborted before any process was spawned",
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("a start cancelled while the process is silent fails the process", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, { env: { [STUB_MODE]: "silent-init" } })
  const controller = new AbortController()
  const starting = createRoleProcessFactory(() => stubFlags())(executable).start(
    spec,
    controller.signal,
  )
  // The abort waits for the process's pid record, which is written once it is spawned and identified: a fixed delay can
  // land in the start checks before the spawn instead, since those walk the plugin's tree and can take longer.
  expect(
    await pollUntil(() => existsSync(join(spec.stateDir, PID_RECORD_FILE)), STARTED_POLLS),
  ).toBe(true)
  controller.abort(new Error("cancelled start"))
  await expect(within(starting, "cancelled start")).rejects.toThrow("cancelled start")
  expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
})

test("a session id that is not an RFC 4122 v4 UUID is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, "not-a-uuid")
  expect(await startRejection(root, spec)).toBe(asRefusal(ROLE_SESSION_ID_REFUSAL))
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("an upper-case session id is refused, since the registry and the process share one lower-case shape", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID.toUpperCase())
  expect(await startRejection(root, spec)).toBe(asRefusal(ROLE_SESSION_ID_REFUSAL))
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("a relative checkout is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID, { cwd: "relative/checkout" })
  expect(await startRejection(root, spec)).toBe("refused: role cwd is not an absolute path")
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})
