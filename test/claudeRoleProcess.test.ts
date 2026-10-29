import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { RoleEvent, RoleProcess, RoleSpec } from "../src/claude/roleContract.ts"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import {
  PID_RECORD_FILE,
  processIdentity,
  signalRoleGroup,
} from "../src/claude/roleProcessRegistry.ts"
import {
  MAX_ABANDONED_CONTROL_REQUESTS,
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_TURN_BYTES,
  ROLE_PERMISSION_MODE,
} from "../src/claude/roleSession.ts"
import { settleAll } from "../src/dispose.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { spawnRoleProcess } from "../src/runShell.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"
import {
  LATE_INTERRUPT_ACK_MS,
  STUB_INIT,
  STUB_INITIALIZE,
  STUB_MCP_STATUS,
  STUB_MODE,
  STUB_RECORD,
  STUB_TEXT,
  STUB_TOOLS,
  stubFlags,
  stubSpec,
  writeClaudeLauncher,
} from "./fixtures/claudeStub.ts"
import { within } from "./timing.ts"

const SESSION_ID = "6f1c2a4e-8b7d-4c3a-9e2f-1a2b3c4d5e6f"
const OTHER_SESSION_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a"
const NO_SIGNAL = new AbortController().signal
const EXIT_WAIT_MS = 10_000
/** The low nine permission bits of a file mode, and the mode a private file gets. */
const TMP_VARIABLE = "TMPDIR"
const PATH_VARIABLE = "PATH"
const OCTAL_MODE_BITS = 0o1000

const CLOSE_GRACE_MS = 1000
/** How long the abandoned-interrupt test waits before its interrupt's own signal gives up. */
const ABANDON_AFTER_MS = 100
const SHORT_GRACE_MS = 100
const IDLE_GRACE_MS = 5000
const INTERRUPT_GRACE_MS = 2000
const ABORT_AFTER_MS = 50
const COMPACT_PRE_TOKENS = 25_563

const scratch = scratchDirectories("claude-role-process-")
/** Every role a test started successfully, closed after it so a failed test cannot block the next one's session. */
const startedRoles = new Set<RoleProcess>()
afterEach(async () => {
  const roles = [...startedRoles]
  startedRoles.clear()
  await settleAll(
    roles.map((role) => role.close(SHORT_GRACE_MS)),
    (failed) => `${failed} role process(es) failed to close`,
  )
})

/** Starts `role` and records it for the afterEach close once the start has succeeded. */
async function startRole(role: RoleProcess, spec: RoleSpec, signal: AbortSignal): Promise<void> {
  await role.start(spec, signal)
  startedRoles.add(role)
}

interface Harness {
  readonly root: string
  readonly spec: RoleSpec
  readonly role: RoleProcess
}

/** A role on the stub, started in a fresh checkout; `env` sets the stub's scenario. */
async function startStub(
  env: Record<string, string> = {},
  overrides: Partial<RoleSpec> = {},
  sessionId = randomUUID(),
): Promise<Harness> {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, sessionId, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), ...env },
    ...overrides,
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(role, spec, NO_SIGNAL), "start")
  return { root, spec, role }
}

async function runTurn(role: RoleProcess, admissionId: string, text: string) {
  await within(role.send(admissionId, text), "send")
  return within(role.awaitTurn(admissionId, NO_SIGNAL), `turn ${admissionId}`)
}

function turnEventsOf(role: RoleProcess): Extract<RoleEvent, { kind: "turn" }>[] {
  return role
    .events()
    .filter((event): event is Extract<RoleEvent, { kind: "turn" }> => event.kind === "turn")
}

/** Settles the role's exit; the bounded wait fails the test instead of hanging. */
function exitOf(role: RoleProcess) {
  return within(role.exited, "exit", EXIT_WAIT_MS)
}

/** The launch record the stub writes when it starts. */
interface LaunchRecord {
  readonly argv: string[]
  readonly cwd: string
  readonly pid: number
  readonly env: Record<string, string>
}

async function launchRecord(path: string): Promise<LaunchRecord> {
  return JSON.parse(await readFile(path, "utf8"))
}

/** Starts a role whose start must be refused, returning the rejection message. */
async function startRejection(root: string, spec: RoleSpec): Promise<string> {
  const executable = await writeClaudeLauncher(root)
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  return within(
    startRole(role, spec, NO_SIGNAL).then(
      () => "started",
      (error: unknown) => errorMessage(error),
    ),
    "refused start",
  )
}

/** Entries of a directory, or none when it does not exist. */
async function treeSnapshot(directory: string): Promise<string[]> {
  return (await readdir(directory).catch(() => [])).sort()
}

test("a started role runs a turn and reports its text, model and per-turn usage", async () => {
  const { role, spec } = await startStub({ [STUB_TEXT]: "ALPHA-7" })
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
  const { role } = await startStub()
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
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  ])
  expect(launch.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1")
  expect(launch.argv).toContain("--disable-slash-commands")
  expect(launch.env.TMPDIR).toBe(join(root, "tmp"))
  expect(launch.env.MAKINA_ROLE_RULES).toBe(join(spec.stateDir, "rules.json"))
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a restart of the same session resumes it with --resume", async () => {
  const recordPath = join(await realpath(await scratch()), "resume.json")
  const { spec, role, root } = await startStub({ [STUB_RECORD]: recordPath })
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
  const { spec, role, root } = await startStub({ [STUB_RECORD]: recordPath })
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

test("a record without its turn marker is refused as malformed before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, "role.json"), JSON.stringify({ sessionId: SESSION_ID }))
  expect(await startRejection(root, spec)).toBe(
    "refused: role record in the state directory is malformed",
  )
  expect(await readFile(join(spec.stateDir, "role.json"), "utf8")).toBe(
    JSON.stringify({ sessionId: SESSION_ID }),
  )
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
  const { role } = await startStub({ [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "long task"), "send")
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  // The stub reports 9 output tokens of which 4 are thinking, so the billed output is 5.
  expect(turn.tokens).toEqual({ input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 })
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("interrupt ends the running turn as interrupted and the process stays up", async () => {
  const { role } = await startStub({ [STUB_MODE]: "hang-turn" })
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
  const { role } = await startStub({ [STUB_MODE]: "late-interrupt-ack" })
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
  const { role } = await startStub({ [STUB_MODE]: "silent-interrupt" })
  const gone = AbortSignal.abort()
  await forEachSequentially(Array.from({ length: MAX_ABANDONED_CONTROL_REQUESTS + 1 }), () =>
    role.interrupt(gone).catch(() => undefined),
  )
  expect((await exitOf(role)).kind).toBe("exit")
})

test("a refused interrupt rejects with the refusal and leaves the turn running", async () => {
  const { role } = await startStub({ [STUB_MODE]: "interrupt-error" })
  await within(role.send("admission-1", "task"), "send")
  await expect(within(role.interrupt(NO_SIGNAL), "refused interrupt")).rejects.toThrow(
    "role control request refused: nothing to interrupt",
  )
  expect(turnEventsOf(role)).toEqual([])
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect((await exitOf(role)).kind).toBe("exit")
  expect(turnEventsOf(role)[0]?.outcome).toBe("interrupted")
})

test("close on an idle role ends the process on stdin close with exit code 0", async () => {
  const { role } = await startStub()
  await within(role.close(IDLE_GRACE_MS), "close")
  expect(await exitOf(role)).toEqual({ kind: "exit", code: 0, signal: null })
})

test("close interrupts a running turn and then ends the process", async () => {
  const { role } = await startStub({ [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "task"), "send")
  await within(role.close(INTERRUPT_GRACE_MS), "close")
  expect(turnEventsOf(role)[0]?.outcome).toBe("interrupted")
  expect((await exitOf(role)).kind).toBe("exit")
})

test("close terminates with SIGTERM when the process ignores stdin close", async () => {
  const { role } = await startStub({ [STUB_MODE]: "ignore-close" })
  await within(role.close(SHORT_GRACE_MS), "close")
  expect(await exitOf(role)).toEqual({ kind: "exit", code: null, signal: "SIGTERM" })
})

/** Longest the event-flood turn may take: its records are written and parsed before the process is killed. */
const FLOOD_TEST_TIMEOUT_MS = 60_000

test(
  "a role process that records more events than its bound fails closed",
  async () => {
    const { role } = await startStub({ [STUB_MODE]: "event-flood" })
    await within(role.send("admission-1", "flood"), "send", FLOOD_TEST_TIMEOUT_MS)
    const turn = await within(
      role.awaitTurn("admission-1", NO_SIGNAL),
      "turn",
      FLOOD_TEST_TIMEOUT_MS,
    )
    expect(turn.outcome).toBe("failed")
    expect(role.events().length).toBeLessThanOrEqual(MAX_ROLE_PROCESS_EVENTS)
  },
  FLOOD_TEST_TIMEOUT_MS,
)

/** Longest a close that must escalate to SIGKILL may take: its grace plus the TERMINATE grace. */
const ESCALATION_TEST_TIMEOUT_MS = 20_000

test(
  "close escalates to SIGKILL when the process ignores SIGTERM and stdin close",
  async () => {
    const { role } = await startStub({ [STUB_MODE]: "ignore-term" })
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
    const undeliverable = (groupPid: number, signal: NodeJS.Signals): string | undefined => {
      if (signal === "SIGKILL") {
        return "EPERM: injected"
      }
      return signalRoleGroup(groupPid, signal)
    }
    const role = createRoleProcessFactory(() => stubFlags(), undeliverable)(executable)
    await within(startRole(role, spec, NO_SIGNAL), "start")
    const { pid } = await launchRecord(recordPath)
    try {
      await expect(role.close(SHORT_GRACE_MS)).rejects.toThrow(
        `role process ${pid} did not exit after SIGKILL: EPERM: injected`,
      )
    } finally {
      // The injected signaller never delivered SIGKILL, so the test reaps the group itself.
      process.kill(-pid, "SIGKILL")
    }
  },
  ESCALATION_TEST_TIMEOUT_MS,
)

test("a manual compaction is recorded from compact_boundary with its pre-compaction size", async () => {
  const { role } = await startStub({ [STUB_MODE]: "compact" })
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
  const { role } = await startStub({ [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "task"), "send")
  const controller = new AbortController()
  const waiting = role.awaitTurn("admission-1", controller.signal)
  controller.abort(new Error("stop waiting"))
  await expect(within(waiting, "aborted wait")).rejects.toThrow("stop waiting")
  expect(turnEventsOf(role)).toEqual([])
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a start aborted before the spawn spawns nothing and writes nothing", async () => {
  const root = await realpath(await scratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, SESSION_ID)
  const controller = new AbortController()
  controller.abort()
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await expect(role.start(spec, controller.signal)).rejects.toThrow(
    "aborted before any process was spawned",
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
  setTimeout(() => controller.abort(new Error("cancelled start")), ABORT_AFTER_MS)
  await expect(within(starting, "cancelled start")).rejects.toThrow("cancelled start")
  expect(await treeSnapshot(spec.stateDir)).not.toContain("pid.json")
})

test("a session id that is not an RFC 4122 v4 UUID is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, "not-a-uuid")
  expect(await startRejection(root, spec)).toBe(
    "refused: role session id is not an RFC 4122 v4 UUID",
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("an upper-case session id is refused, since the registry and the process share one lower-case shape", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID.toUpperCase())
  expect(await startRejection(root, spec)).toBe(
    "refused: role session id is not an RFC 4122 v4 UUID",
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("a relative checkout is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID, { cwd: "relative/checkout" })
  expect(await startRejection(root, spec)).toBe("refused: role cwd is not an absolute path")
  expect(await treeSnapshot(spec.stateDir)).toEqual([])
})

test("a state directory that belongs to another session is refused and left unchanged", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, "role.json"), JSON.stringify({ sessionId: OTHER_SESSION_ID }))
  expect(await startRejection(root, spec)).toBe(
    `refused: state directory belongs to role session ${OTHER_SESSION_ID}`,
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual(["role.json"])
  expect(await readFile(join(spec.stateDir, "role.json"), "utf8")).toBe(
    JSON.stringify({ sessionId: OTHER_SESSION_ID }),
  )
})

test("a malformed role record in the state directory is refused before anything is written", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  await mkdir(spec.stateDir, { recursive: true })
  await writeFile(join(spec.stateDir, "role.json"), "{not json")
  expect(await startRejection(root, spec)).toBe(
    "refused: role record in the state directory is not JSON",
  )
  expect(await treeSnapshot(spec.stateDir)).toEqual(["role.json"])
})

test("a second start of the same process is refused", async () => {
  const { spec, role } = await startStub()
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
    "refused: role initialize reports permission mode default, not dontAsk",
  )
  expect((await exitOf(role)).signal).toBe("SIGKILL")
  expect(await treeSnapshot(spec.stateDir)).not.toContain("pid.json")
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

test("a start whose executable does not exist is refused without a recorded process", async () => {
  const root = await realpath(await scratch())
  const spec = stubSpec(root, SESSION_ID)
  const role = createRoleProcessFactory(() => stubFlags())(join(root, "no-such-claude"))
  await expect(startRole(role, spec, NO_SIGNAL)).rejects.toThrow("no pid after spawn")
  expect(await treeSnapshot(spec.stateDir)).not.toContain("pid.json")
})

test("a turn whose init offers a denied tool fails and kills the process", async () => {
  const { role } = await startStub({ [STUB_TOOLS]: '["Read","WebFetch"]' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toBe("role init offers denied tools: WebFetch")
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a turn whose init reports another session fails", async () => {
  const { role, spec } = await startStub({ [STUB_INIT]: `{"session_id":"${OTHER_SESSION_ID}"}` })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe(`role init reports session ${OTHER_SESSION_ID}, not ${spec.sessionId}`)
})

test("a turn whose init reports another checkout fails", async () => {
  const { role } = await startStub({ [STUB_INIT]: '{"cwd":"/elsewhere"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports cwd /elsewhere, not the role checkout")
})

test("a turn whose init reports another permission mode fails", async () => {
  const { role } = await startStub({ [STUB_INIT]: '{"permissionMode":"default"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports permission mode default, not dontAsk")
})

test("a turn whose init reports a model other than the pin fails", async () => {
  const { role } = await startStub({ [STUB_INIT]: '{"model":"claude-opus-4-7"}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init reports model claude-opus-4-7, not the pinned haiku")
})

test("a turn whose init lists an MCP server that is not connected fails", async () => {
  const { role } = await startStub({ [STUB_MCP_STATUS]: "failed" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role MCP server makina is failed, not connected")
})

test("a turn whose init lists an unconfigured MCP server fails", async () => {
  const { role } = await startStub({
    [STUB_INIT]:
      '{"mcp_servers":[{"name":"makina","status":"connected"},{"name":"rogue","status":"connected"}]}',
  })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init lists MCP server rogue, which the role does not configure")
})

test("a turn whose init omits a configured MCP server fails", async () => {
  const { role } = await startStub({ [STUB_INIT]: '{"mcp_servers":[]}' })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role init does not report MCP server makina")
})

test("a result that arrives before its turn's init fails the turn", async () => {
  const { role } = await startStub({ [STUB_MODE]: "no-init" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role result arrived before its init was validated")
})

test("a result that names another session fails the turn", async () => {
  const { role } = await startStub({ [STUB_MODE]: "result-session" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toBe("role result reports session 00000000-0000-4000-8000-000000000000")
})

test("a second result with no turn in flight fails the process", async () => {
  const { role } = await startStub({ [STUB_MODE]: "double-result" })
  expect((await runTurn(role, "admission-1", "task")).outcome).toBe("succeeded")
  expect((await exitOf(role)).signal).toBe("SIGKILL")
})

test("a malformed stream record fails the turn in flight", async () => {
  const { role } = await startStub({ [STUB_MODE]: "garbage" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toContain("role stream record is malformed")
})

test("an oversized stream record fails the turn in flight", async () => {
  const { role } = await startStub({ [STUB_MODE]: "oversize" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.error).toContain("exceeded")
})

test("a process that exits mid-turn fails the turn with its exit code", async () => {
  const { role } = await startStub({ [STUB_MODE]: "exit-on-turn" })
  const turn = await runTurn(role, "admission-1", "task")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toContain("exited with code 3 before its turn result")
})

test("send refuses an empty admission, empty text, a reused admission and a second turn in flight", async () => {
  const { role } = await startStub({ [STUB_MODE]: "hang-turn" })
  const before = role.events().length
  await expect(role.send("", "task")).rejects.toThrow("turn admission id is empty")
  await expect(role.send("admission-1", "")).rejects.toThrow("turn text is empty")
  await within(role.send("admission-1", "task"), "send")
  await expect(role.send("admission-2", "again")).rejects.toThrow("a turn is already in flight")
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  const settled = role.events().length
  await expect(role.send("admission-1", "task")).rejects.toThrow(
    "admission admission-1 was already sent",
  )
  expect(turnEventsOf(role).map((event) => event.admissionId)).toEqual(["admission-1"])
  expect(role.events().length).toBe(settled)
  expect(settled).toBeGreaterThan(before)
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("send refuses text over the turn bound and leaves the role idle", async () => {
  const { role } = await startStub()
  await expect(role.send("admission-1", "x".repeat(MAX_ROLE_TURN_BYTES + 1))).rejects.toThrow(
    `turn text exceeds ${MAX_ROLE_TURN_BYTES} bytes`,
  )
  expect((await runTurn(role, "admission-2", "fits")).outcome).toBe("succeeded")
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("send and interrupt refuse a role that was never started", async () => {
  const root = await realpath(await scratch())
  const role = createRoleProcessFactory(() => stubFlags())(join(root, "unused"))
  await expect(role.send("admission-1", "task")).rejects.toThrow(
    "role process has not been started",
  )
  await expect(role.interrupt(NO_SIGNAL)).rejects.toThrow("role process has not been started")
  await expect(role.awaitTurn("admission-1", NO_SIGNAL)).rejects.toThrow(
    "no turn was admitted as admission-1",
  )
  expect(role.events()).toEqual([])
})

test("send refuses a role whose process has exited", async () => {
  const { role } = await startStub({ [STUB_MODE]: "exit-on-turn" })
  await runTurn(role, "admission-1", "task")
  await expect(role.send("admission-2", "again")).rejects.toThrow("is no longer running")
})

test("a missing turn admission is refused with its id", async () => {
  const { role } = await startStub()
  await expect(role.awaitTurn("never-sent", NO_SIGNAL)).rejects.toThrow(
    "no turn was admitted as never-sent",
  )
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("a started role's state directory holds private files and no pid record once closed", async () => {
  const { spec, role } = await startStub()
  const names = ["mcp.json", "rules.json", "role.json", "stream.jsonl"]
  const entries = await Promise.all(names.map((name) => stat(join(spec.stateDir, name))))
  for (const entry of entries) {
    expect(entry.mode % OCTAL_MODE_BITS).toBe(PRIVATE_FILE_MODE)
  }
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect(await treeSnapshot(spec.stateDir)).not.toContain("pid.json")
})
