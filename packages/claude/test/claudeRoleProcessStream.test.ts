import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { PRIVATE_FILE_MODE } from "@makina/core/fsPath.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import {
  PID_RECORD_FILE,
  readPidRecord,
  reapRecordedRoleProcess,
} from "../src/roleProcessRegistry.ts"
import { MCP_CONFIG_FILE, RULES_FILE } from "../src/roleProcessStateFiles.ts"
import {
  MAX_ROLE_STREAM_LINE_BYTES,
  MAX_ROLE_TURN_BYTES,
  ROLE_PERMISSION_MODE,
} from "../src/roleSession.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  exitOf,
  NO_SIGNAL,
  OCTAL_MODE_BITS,
  runTurn,
  startStub,
  treeSnapshot,
  turnEventsOf,
  undeliverableGroupSignal,
} from "./claudeRoleProcessHarness.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_INIT, STUB_MODE } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-role-process-")
/** Bound on a close that waits out the terminate grace before its SIGKILL. */
const UNDELIVERED_CLOSE_BUDGET_MS = 15_000
afterEach(closeStartedRoles)

test("a turn whose init omits a configured MCP server fails", async () => {
  const { role } = await startStub(scratch, { [STUB_INIT]: '{"mcp_servers":[]}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init does not report MCP server makina")
})

test("a process failure that coincides with a requested interrupt settles the turn failed with its text", async () => {
  const { role } = await startStub(scratch, {
    [STUB_MODE]: "hang-turn",
    [STUB_INIT]: '{"permissionMode":"default"}',
  })
  const sent = role.send("admission-1", "task", NO_SIGNAL)
  ignoreRejection(role.interrupt(NO_SIGNAL))
  await within(sent, "send")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn).toMatchObject({
    outcome: "failed",
    lostToExit: true,
    error: `role init reports permission mode default, not ${ROLE_PERMISSION_MODE}`,
  })
})

test("a process failure that coincides with a close settles the turn failed with its text", async () => {
  const { role } = await startStub(scratch, {
    [STUB_MODE]: "hang-turn",
    [STUB_INIT]: '{"permissionMode":"default"}',
  })
  const sent = role.send("admission-1", "task", NO_SIGNAL)
  const closed = role.close(CLOSE_GRACE_MS)
  await within(sent, "send")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn).toMatchObject({
    outcome: "failed",
    error: `role init reports permission mode default, not ${ROLE_PERMISSION_MODE}`,
  })
  await within(closed, "close")
})

test("a result that arrives before its turn's init fails the turn", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "no-init" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role result arrived before its init was validated")
})

test("a result that names another session fails the turn", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "result-session" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role result reports session 00000000-0000-4000-8000-000000000000")
})

test("a second result with no turn in flight fails the process", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "double-result" })
  expect((await runTurn(role, "admission-1", "task")).outcome).toBe("succeeded")
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a malformed stream record fails the turn in flight", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "garbage" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toContain("role stream record is malformed")
})

test("an oversized stream record fails the turn in flight", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "oversize" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toContain("exceeded")
})

test("a complete stream record past the line bound is refused unparsed, though its newline arrived", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "oversize-line" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toBe(`role stream record exceeded ${MAX_ROLE_STREAM_LINE_BYTES} bytes`)
})

test("a process that exits mid-turn fails the turn with its exit code", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "exit-on-turn" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.lostToExit).toBe(true)
  expect(turn.error).toContain("exited with code 3 before its turn result")
})

test("send refuses an empty admission, empty text, a reused admission and a second turn in flight", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  const before = role.events().length
  await expect(role.send("", "task", NO_SIGNAL)).rejects.toThrow("turn admission id is empty")
  await expect(role.send("admission-1", "", NO_SIGNAL)).rejects.toThrow("turn text is empty")
  await within(role.send("admission-1", "task", NO_SIGNAL), "send")
  await expect(role.send("admission-2", "again", NO_SIGNAL)).rejects.toThrow(
    "a turn is already in flight",
  )
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  const settled = role.events().length
  await expect(role.send("admission-1", "task", NO_SIGNAL)).rejects.toThrow(
    "admission admission-1 was already sent",
  )
  expect(turnEventsOf(role).map((event) => event.admissionId)).toEqual(["admission-1"])
  expect(role.events().length).toBe(settled)
  expect(settled).toBeGreaterThan(before)
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("send refuses text over the turn bound and leaves the role idle", async () => {
  const { role } = await startStub(scratch)
  await expect(
    role.send("admission-1", "x".repeat(MAX_ROLE_TURN_BYTES + 1), NO_SIGNAL),
  ).rejects.toThrow(`turn text exceeds ${MAX_ROLE_TURN_BYTES} bytes`)
  expect((await runTurn(role, "admission-2", "fits")).outcome).toBe("succeeded")
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("send and interrupt refuse a role that was never started", async () => {
  const root = await realpath(await scratch())
  const role = createRoleProcessFactory(() => stubFlags())(join(root, "unused"))
  await expect(role.send("admission-1", "task", NO_SIGNAL)).rejects.toThrow(
    "role process has not been started",
  )
  await expect(role.interrupt(NO_SIGNAL)).rejects.toThrow("role process has not been started")
  await expect(role.awaitTurn("admission-1", NO_SIGNAL)).rejects.toThrow(
    "no turn was admitted as admission-1",
  )
  expect(role.events()).toEqual([])
})

test("send refuses a role whose process has exited", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "exit-on-turn" })
  await runTurn(role, "admission-1", "task")
  await expect(role.send("admission-2", "again", NO_SIGNAL)).rejects.toThrow("is no longer running")
})

test("a missing turn admission is refused with its id", async () => {
  const { role } = await startStub(scratch)
  await expect(role.awaitTurn("never-sent", NO_SIGNAL)).rejects.toThrow(
    "no turn was admitted as never-sent",
  )
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a started role's state directory holds private files and no pid record once closed", async () => {
  const { spec, role } = await startStub(scratch)
  const names = [MCP_CONFIG_FILE, RULES_FILE, ROLE_RECORD_FILE]
  const entries = await Promise.all(names.map((name) => stat(join(spec.stateDir, name))))
  for (const entry of entries) {
    expect(entry.mode % OCTAL_MODE_BITS).toBe(PRIVATE_FILE_MODE)
  }
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
})

test(
  "a close whose group SIGTERM is undeliverable rejects naming the group failure and keeps the pid record, even though the exit was clean",
  async () => {
    const root = await realpath(await scratch())
    const executable = await writeClaudeLauncher(root)
    const spec = stubSpec(root, randomUUID(), {
      env: { [TMP_VARIABLE]: join(root, "tmp"), [STUB_MODE]: "ignore-close" },
    })
    const role = createRoleProcessFactory(
      () => stubFlags(),
      undeliverableGroupSignal("SIGTERM"),
    )(executable)
    await within(role.start(spec, NO_SIGNAL), "start")
    // The close sends SIGTERM at once, then waits the terminate grace before its SIGKILL.
    const closed = await within(
      role.close(0).then(
        () => undefined,
        (error: unknown) => error,
      ),
      "close",
      UNDELIVERED_CLOSE_BUDGET_MS,
    )
    expect(String(closed)).toContain("could not be signalled after its exit: EPERM: injected")
    expect(await readPidRecord(spec.stateDir)).toBeDefined()
    await reapRecordedRoleProcess(spec.stateDir)
  },
  UNDELIVERED_CLOSE_BUDGET_MS,
)

test("a leader exit whose group SIGKILL is undeliverable rejects the exit and keeps the pid record", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, randomUUID(), {
    env: { [TMP_VARIABLE]: join(root, "tmp"), [STUB_MODE]: "exit-on-turn" },
  })
  const role = createRoleProcessFactory(
    () => stubFlags(),
    undeliverableGroupSignal("SIGKILL"),
  )(executable)
  await within(role.start(spec, NO_SIGNAL), "start")
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toContain("EPERM: injected")
  const exitFailure = await within(
    role.exited.then(
      () => undefined,
      (error: unknown) => error,
    ),
    "exit",
  )
  expect(String(exitFailure)).toContain("could not be signalled")
  expect(await readPidRecord(spec.stateDir)).toBeDefined()
  // The leader and its group are gone, so the reap removes the kept record without signalling a live process.
  await reapRecordedRoleProcess(spec.stateDir)
  expect(await readPidRecord(spec.stateDir)).toBeUndefined()
})
