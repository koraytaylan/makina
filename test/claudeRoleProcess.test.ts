import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RULES_VARIABLE } from "../src/claude/roleEnv.ts"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import {
  PID_RECORD_FILE,
  processIdentity,
  readPidRecord,
  signalRoleGroup,
} from "../src/claude/roleProcessRegistry.ts"
import {
  AUTO_MEMORY_VARIABLE,
  MAX_ROLE_RECORD_BYTES,
  ROLE_RECORD_FILE,
  ROLE_RECORD_MALFORMED,
  RULES_FILE,
} from "../src/claude/roleProcessStart.ts"
import { MAX_ABANDONED_CONTROL_REQUESTS, ROLE_PERMISSION_MODE } from "../src/claude/roleSession.ts"
import { spawnRoleProcess } from "../src/runShell.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  ABANDON_AFTER_MS,
  CLOSE_GRACE_MS,
  closeStartedRoles,
  exitOf,
  launchRecord,
  NO_SIGNAL,
  PATH_VARIABLE,
  runTurn,
  SESSION_ID,
  startRejection,
  startRole,
  startStub,
  TMP_VARIABLE,
  treeSnapshot,
  turnEventsOf,
} from "./claudeRoleProcessHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import {
  LATE_INTERRUPT_ACK_MS,
  STUB_MODE,
  STUB_RECORD,
  STUB_TEXT,
} from "./fixtures/claudeStubNames.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-process-")
afterEach(closeStartedRoles)

test("a started role runs a turn and reports its text, model and per-turn usage", async () => {
  const { role, spec } = await startStub(scratch, { [STUB_TEXT]: "ALPHA-7" })
  const turn = await runTurn(role, "admission-1", "say the token")
  expect(turn).toEqual({
    kind: "turn",
    admissionId: "admission-1",
    outcome: "succeeded",
    error: undefined,
    tokens: { input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 },
  })
  expect(role.events()).toContainEqual({
    kind: "assistant",
    messageId: "msg_stub_1",
    text: "ALPHA-7",
    model: "claude-haiku-5-5",
    stopReason: null,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  })
  expect(role.sessionId).toBe(spec.sessionId)
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("one process carries several turns, each settled in order", async () => {
  const { role } = await startStub(scratch)
  await runTurn(role, "admission-1", "first")
  await runTurn(role, "admission-2", "second")
  expect(turnEventsOf(role).map((event) => [event.admissionId, event.outcome])).toEqual([
    ["admission-1", "succeeded"],
    ["admission-2", "succeeded"],
  ])
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a launched role gets the flags, checkout and scrubbed environment its spec names", async () => {
  const recordPath = "claude-role-record.json"
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), [STUB_RECORD]: join(root, recordPath) },
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(role, spec, NO_SIGNAL), "start")
  const launch = await launchRecord(join(root, recordPath))
  expect(launch.cwd).toBe(root)
  expect(launch.argv).toEqual(
    expect.arrayContaining([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "haiku",
      "--effort",
      "low",
      "--permission-mode",
      ROLE_PERMISSION_MODE,
      "--allowedTools=Read,Write",
      "--disallowedTools=WebFetch,WebSearch",
      "--strict-mcp-config",
      "--session-id",
      SESSION_ID,
    ]),
  )
  expect(launch.argv).toContain("--mcp-config")
  expect(launch.argv).not.toContain("--resume")
  expect(launch.env.CLAUDECODE).toBeUndefined()
  expect(launch.env.ANTHROPIC_API_KEY).toBeUndefined()
  // The only Claude Code variable a role carries is the one the engine sets to keep auto memory off.
  expect(Object.keys(launch.env).filter((name) => name.startsWith("CLAUDE_"))).toEqual([
    AUTO_MEMORY_VARIABLE,
  ])
  expect(launch.env[AUTO_MEMORY_VARIABLE]).toBe("1")
  expect(launch.argv).toContain("--disable-slash-commands")
  // A role's checkout is writable by the role, so its project and local settings must never load.
  expect(launch.argv[launch.argv.indexOf("--setting-sources") + 1]).toBe("user")
  expect(launch.env.TMPDIR).toBe(join(root, "tmp"))
  expect(launch.env[ROLE_RULES_VARIABLE]).toBe(join(spec.stateDir, RULES_FILE))
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a restart of the same session resumes it with --resume", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const { spec, role, root } = await startStub(scratch, { [STUB_RECORD]: recordPath })
  await runTurn(role, "admission-1", "remember")
  await within(role.close(CLOSE_GRACE_MS), "close")
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(
    startRole(again, { ...spec, env: { ...spec.env, [STUB_RECORD]: recordPath } }, NO_SIGNAL),
    "restart",
  )
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--resume")
  expect(launch.argv).not.toContain("--session-id")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a restart before any turn was written starts the session with --session-id, since no transcript exists to resume", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const { spec, role, root } = await startStub(scratch, { [STUB_RECORD]: recordPath })
  await within(role.close(CLOSE_GRACE_MS), "close")
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(
    startRole(again, { ...spec, env: { ...spec.env, [STUB_RECORD]: recordPath } }, NO_SIGNAL),
    "restart",
  )
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--session-id")
  expect(launch.argv).not.toContain("--resume")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a first turn Claude never answers leaves no turn record, so a restart starts a new session", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const hang = { [STUB_MODE]: "hang-turn", [STUB_RECORD]: recordPath }
  const { spec, role, root } = await startStub(scratch, hang)
  await within(role.send("admission-1", "remember"), "send")
  const pid = (await within(readPidRecord(spec.stateDir), "pid record"))?.pid ?? 0
  signalRoleGroup(pid, "SIGKILL")
  await within(role.exited, "exit")
  expect(JSON.parse(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8"))).toEqual({
    sessionId: spec.sessionId,
    turnSent: false,
  })
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(again, { ...spec, env: { ...spec.env, ...hang } }, NO_SIGNAL), "restart")
  const launch = await launchRecord(recordPath)
  expect(launch.argv).toContain("--session-id")
  expect(launch.argv).not.toContain("--resume")
  await within(again.close(CLOSE_GRACE_MS), "close")
})

test("a record without its turn marker is refused as malformed before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, ROLE_RECORD_FILE), JSON.stringify({ sessionId: SESSION_ID }))
  expect(await startRejection(root, spec)).toBe(`refused: ${ROLE_RECORD_MALFORMED}`)
  expect(await readFile(join(spec.stateDir, ROLE_RECORD_FILE), "utf8")).toBe(
    JSON.stringify({ sessionId: SESSION_ID }),
  )
})

test("an oversize role record is refused as unreadable before anything is written, and kept unchanged", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  const path = join(spec.stateDir, ROLE_RECORD_FILE)
  const oversize = `{"sessionId":"${"x".repeat(MAX_ROLE_RECORD_BYTES)}"}`
  await writeFile(path, oversize)
  expect(await startRejection(root, spec)).toBe(
    `refused: ${path} exceeds ${MAX_ROLE_RECORD_BYTES} bytes`,
  )
  expect(await readFile(path, "utf8")).toBe(oversize)
})

test("a start is refused while another live engine supervises the session's recorded process", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  const owner = spawnRoleProcess("/bin/sh", ["-c", "sleep 30; :"], {
    cwd: root,
    env: { [PATH_VARIABLE]: "/usr/bin:/bin" },
  })
  const child = spawnRoleProcess("/bin/sh", ["-c", "sleep 30; :", SESSION_ID], {
    cwd: root,
    env: { [PATH_VARIABLE]: "/usr/bin:/bin" },
  })
  try {
    const ownerIdentity = await within(processIdentity(owner.pid ?? 0), "owner identity")
    const childIdentity = await within(processIdentity(child.pid ?? 0), "child identity")
    const record = JSON.stringify({
      pid: child.pid ?? 0,
      startTime: childIdentity?.startTime ?? "",
      sessionId: SESSION_ID,
      owner: { pid: owner.pid ?? 0, startTime: ownerIdentity?.startTime ?? "" },
    })
    await mkdir(spec.stateDir, { recursive: true })
    await writeFile(join(spec.stateDir, PID_RECORD_FILE), record)
    expect(await startRejection(root, spec)).toBe(
      `refused: role session ${SESSION_ID} is still supervised by another live engine`,
    )
    expect(await readFile(join(spec.stateDir, PID_RECORD_FILE), "utf8")).toBe(record)
    expect(await treeSnapshot(spec.stateDir)).toEqual([PID_RECORD_FILE])
  } finally {
    child.kill("SIGKILL")
    owner.kill("SIGKILL")
  }
})

test("an interrupted turn is billed from its assistant usage, since its result reports none", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "long task"), "send")
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  // The stub reports 9 output tokens of which 4 are thinking, so the billed output is 5.
  expect(turn.tokens).toEqual({ input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 })
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("interrupt ends the running turn as interrupted and the process stays up", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "long task"), "send")
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  expect(turn.error).toContain("Request interrupted")
  const exit = role.events().find((event) => event.kind === "exit")
  expect(exit).toBeUndefined()
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("an interrupt whose waiter gave up keeps the process up when its late acknowledgement arrives", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "late-interrupt-ack" })
  await within(role.send("admission-1", "long task"), "send")
  const gaveUp = AbortSignal.timeout(ABANDON_AFTER_MS)
  await expect(within(role.interrupt(gaveUp), "abandoned interrupt")).rejects.toThrow()
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  await Bun.sleep(LATE_INTERRUPT_ACK_MS * 2)
  expect(role.events().some((event) => event.kind === "exit")).toBe(false)
  await within(role.interrupt(NO_SIGNAL), "usable interrupt")
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a process that abandons more control requests than its bound fails closed", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "silent-interrupt" })
  const gone = AbortSignal.abort()
  await forEachSequentially(Array.from({ length: MAX_ABANDONED_CONTROL_REQUESTS + 1 }), () =>
    role.interrupt(gone).catch(() => undefined),
  )
  expect((await exitOf(role)).kind).toBe("exit")
})

test("a refused interrupt rejects with the refusal and leaves the turn running", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "interrupt-error" })
  await within(role.send("admission-1", "task"), "send")
  await expect(within(role.interrupt(NO_SIGNAL), "refused interrupt")).rejects.toThrow(
    "refused: role control request: nothing to interrupt",
  )
  expect(turnEventsOf(role)).toEqual([])
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect((await exitOf(role)).kind).toBe("exit")
  expect(turnEventsOf(role)[0]?.outcome).toBe("interrupted")
})
