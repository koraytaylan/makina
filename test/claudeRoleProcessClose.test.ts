import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import { createRoleSupervisor } from "../src/claude/roleProcesses.ts"
import { PID_RECORD_FILE } from "../src/claude/roleProcessRegistry.ts"
import { ROLE_RECORD_FILE } from "../src/claude/roleProcessStart.ts"
import { ROLE_PERMISSION_MODE } from "../src/claude/roleSession.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { noop } from "../src/noop.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  exitOf,
  NO_SIGNAL,
  OTHER_SESSION_ID,
  runTurn,
  startRejection,
  startRole,
  startStub,
  treeSnapshot,
  undeliverableGroupSignal,
} from "./claudeRoleProcessHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import {
  STUB_INIT,
  STUB_INITIALIZE,
  STUB_MCP_STATUS,
  STUB_MODE,
  STUB_TOOLS,
} from "./fixtures/claudeStubNames.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-process-")
afterEach(closeStartedRoles)

test("a state directory that belongs to another session is refused and left unchanged", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(
    join(spec.stateDir, ROLE_RECORD_FILE),
    JSON.stringify({ sessionId: OTHER_SESSION_ID }),
  )
  expect(await startRejection(root, spec)).toBe(
    `refused: state directory belongs to role session ${OTHER_SESSION_ID}`,
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual([ROLE_RECORD_FILE])
  expect(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8")).toBe(
    JSON.stringify({ sessionId: OTHER_SESSION_ID }),
  )
})

test("a malformed role record in the state directory is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, ROLE_RECORD_FILE), "{not json")
  expect(await startRejection(root, spec)).toBe(
    "refused: role record in the state directory is not JSON",
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual([ROLE_RECORD_FILE])
})

test("a second start of the same process is refused", async () => {
  const { spec, role } = await startStub(scratch)
  await expect(startRole(role, spec, NO_SIGNAL)).rejects.toThrow(
    `role process for ${spec.sessionId} was already started`,
  )
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a start whose initialize reply names another permission mode fails and kills the process", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, {
    env: { [STUB_INITIALIZE]: '{"current_permission_mode":"default"}' },
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await expect(startRole(role, spec, NO_SIGNAL)).rejects.toThrow(
    `refused: role initialize reports permission mode default, not ${ROLE_PERMISSION_MODE}`,
  )
  expect((await exitOf(role)).signal).toBe("SIGKILL")
  expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
})

test("a start whose initialize reply names another pid is refused", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, { env: { [STUB_INITIALIZE]: '{"pid":1}' } })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await expect(startRole(role, spec, NO_SIGNAL)).rejects.toThrow(
    "refused: role initialize reports pid 1",
  )
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a start whose executable does not exist is refused with its spawn error and no recorded process", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  const role = createRoleProcessFactory(() => stubFlags())(join(root, "no-such-claude"))
  const failure = await startRole(role, spec, NO_SIGNAL).then(
    () => "started",
    (error: unknown) => errorMessage(error),
  )
  expect(failure).toContain("role process could not be spawned: ")
  expect(failure).toContain("ENOENT")
  expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
})

test("a turn whose init offers a denied tool fails and kills the process", async () => {
  const { role } = await startStub(scratch, { [STUB_TOOLS]: '["Read","WebFetch"]' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toBe("role init offers denied tools: WebFetch")
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a turn whose init reports another session fails", async () => {
  const { role, spec } = await startStub(scratch, {
    [STUB_INIT]: `{"session_id":"${OTHER_SESSION_ID}"}`,
  })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe(`role init reports session ${OTHER_SESSION_ID}, not ${spec.sessionId}`)
})

test("a turn whose init reports another checkout fails", async () => {
  const { role } = await startStub(scratch, { [STUB_INIT]: '{"cwd":"/elsewhere"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports cwd /elsewhere, not the role checkout")
})

test("a turn whose init reports another permission mode fails", async () => {
  const { role } = await startStub(scratch, { [STUB_INIT]: '{"permissionMode":"default"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe(`role init reports permission mode default, not ${ROLE_PERMISSION_MODE}`)
})

test("a turn whose init reports a model other than the pin fails", async () => {
  const { role } = await startStub(scratch, { [STUB_INIT]: '{"model":"claude-opus-4-7"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports model claude-opus-4-7, not the pinned haiku")
})

test("a turn whose init reports a longer id than a full-id pin fails", async () => {
  const { role } = await startStub(
    scratch,
    { [STUB_INIT]: '{"model":"claude-opus-4-1"}' },
    { pin: { model: "claude-opus-4", effort: "low" } },
  )
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports model claude-opus-4-1, not the pinned claude-opus-4")
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a turn whose init reports the pinned full id succeeds", async () => {
  const { role } = await startStub(
    scratch,
    { [STUB_INIT]: '{"model":"claude-opus-4"}' },
    { pin: { model: "claude-opus-4", effort: "low" } },
  )
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBeUndefined()
  expect(turn.outcome).toBe("succeeded")
})

test("a turn whose init lists an MCP server that is not connected fails", async () => {
  const { role } = await startStub(scratch, { [STUB_MCP_STATUS]: "failed" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role MCP server makina is failed, not connected")
})

test("a turn whose init lists an unconfigured MCP server fails", async () => {
  const { role } = await startStub(scratch, {
    [STUB_INIT]:
      '{"mcp_servers":[{"name":"makina","status":"connected"},{"name":"rogue","status":"connected"}]}',
  })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init lists MCP server rogue, which the role does not configure")
})

test("a role whose exit left its group unsignalable stays tracked through the real close, and a start is refused", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, { env: { [STUB_MODE]: "exit-on-turn" } })
  const supervisor = createRoleSupervisor({
    createProcess: createRoleProcessFactory(() => stubFlags(), undeliverableGroupSignal("SIGKILL")),
    executable,
    graceMs: CLOSE_GRACE_MS,
  })
  await within(supervisor.start(spec, NO_SIGNAL), "start")
  const handle = supervisor.process(SESSION_ID)
  if (handle === undefined) {
    throw new Error("the started role is not tracked")
  }
  await within(handle.send("admission-1", "task", NO_SIGNAL), "send")
  await within(handle.exited.catch(noop), "exit")
  await expect(supervisor.start(spec, NO_SIGNAL)).rejects.toThrow(
    `refused: role ${SESSION_ID} exited, but its process group could not be signalled; it stays tracked and cannot start again`,
  )
  expect(supervisor.process(SESSION_ID)).toBe(handle)
  expect(supervisor.handles(SESSION_ID)).toHaveLength(1)
  // The real close awaits the rejected exit, so the end fails with the group failure and the role stays tracked.
  await expect(within(supervisor.end(SESSION_ID), "end")).rejects.toThrow(
    "refused: role process group could not be signalled after its exit: EPERM: injected",
  )
  expect(supervisor.process(SESSION_ID)).toBe(handle)
  expect(await treeSnapshot(spec.stateDir)).toContain(PID_RECORD_FILE)
})

test("a role whose exit could not remove its pid record stays tracked and refused while the obstruction lasts, then a later end frees its slot", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, { env: { [STUB_MODE]: "exit-on-turn" } })
  const supervisor = createRoleSupervisor({
    createProcess: createRoleProcessFactory(() => stubFlags()),
    executable,
    graceMs: CLOSE_GRACE_MS,
  })
  await within(supervisor.start(spec, NO_SIGNAL), "start")
  const handle = supervisor.process(SESSION_ID)
  if (handle === undefined) {
    throw new Error("the started role is not tracked")
  }
  // A directory where the pid record sits makes its removal fail, as an unremovable record would.
  await rm(join(spec.stateDir, PID_RECORD_FILE))
  await mkdir(join(spec.stateDir, PID_RECORD_FILE))
  await within(handle.send("admission-1", "task", NO_SIGNAL), "send")
  await within(handle.exited.catch(noop), "exit")
  await expect(supervisor.start(spec, NO_SIGNAL)).rejects.toThrow(
    `refused: role ${SESSION_ID} exited, but its pid record could not be removed; it stays tracked and cannot start again`,
  )
  expect(supervisor.process(SESSION_ID)).toBe(handle)
  expect(supervisor.handles(SESSION_ID)).toHaveLength(1)
  await expect(within(supervisor.end(SESSION_ID), "end")).rejects.toThrow(
    `refused: pid record ${join(spec.stateDir, PID_RECORD_FILE)} could not be removed, so it is kept: `,
  )
  expect(supervisor.process(SESSION_ID)).toBe(handle)
  expect((await stat(join(spec.stateDir, PID_RECORD_FILE))).isDirectory()).toBe(true)
  // Once the obstruction is cleared, a later end removes the kept record, closes the role and frees its slot.
  await rm(join(spec.stateDir, PID_RECORD_FILE), { recursive: true })
  await within(supervisor.end(SESSION_ID), "end after the obstruction is cleared")
  expect(supervisor.process(SESSION_ID)).toBeUndefined()
  expect(supervisor.handles(SESSION_ID)).toHaveLength(1)
  expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
  await within(supervisor.drain(), "drain after the role is freed")
})
