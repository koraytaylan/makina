import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { TMP_VARIABLE } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { ROLE_RULES_VARIABLE, SCRUBBED_PREFIX } from "../src/roleEnv.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { ROLE_SETTING_SOURCES } from "../src/roleProcessArguments.ts"
import { processIdentity } from "../src/roleProcessIdentity.ts"
import { PID_RECORD_FILE } from "../src/roleProcessRegistry.ts"
import { AUTO_MEMORY_VARIABLE } from "../src/roleProcessStart.ts"
import { MAX_ROLE_RECORD_BYTES, RULES_FILE } from "../src/roleProcessStateFiles.ts"
import { MAX_ABANDONED_CONTROL_REQUESTS, ROLE_PERMISSION_MODE } from "../src/roleSession.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  ABANDON_AFTER_MS,
  CLOSE_GRACE_MS,
  closeStartedRoles,
  exitOf,
  launchRecord,
  NO_SIGNAL,
  PATH_VARIABLE,
  runTurn,
  startRejection,
  startRole,
  startStub,
  treeSnapshot,
  turnEventsOf,
} from "./claudeRoleProcessHarness.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import {
  LATE_INTERRUPT_ACK_MS,
  STUB_MODE,
  STUB_RECORD,
  STUB_TEXT,
} from "./fixtures/claudeStubNames.ts"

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
  expect(launch.cwd).toBe(spec.cwd)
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
  expect(Object.keys(launch.env).filter((name) => name.startsWith(SCRUBBED_PREFIX))).toEqual([
    AUTO_MEMORY_VARIABLE,
  ])
  expect(launch.env[AUTO_MEMORY_VARIABLE]).toBe("1")
  expect(launch.argv).toContain("--disable-slash-commands")
  // A role's checkout is writable by the role, so its project and local settings must never load.
  expect(launch.argv[launch.argv.indexOf("--setting-sources") + 1]).toBe(ROLE_SETTING_SOURCES)
  expect(launch.env.TMPDIR).toBe(join(root, "tmp"))
  expect(launch.env[ROLE_RULES_VARIABLE]).toBe(join(spec.stateDir, RULES_FILE))
  await within(role.close(CLOSE_GRACE_MS), "close")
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
      `refused: role session ${SESSION_ID} is still supervised by another live Claude Code process`,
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
  await within(role.send("admission-1", "long task", NO_SIGNAL), "send")
  await within(role.interrupt(NO_SIGNAL), "interrupt")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  // The stub reports 9 output tokens of which 4 are thinking, so the billed output is 5.
  expect(turn.tokens).toEqual({ input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 })
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("interrupt ends the running turn as interrupted and the process stays up", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "hang-turn" })
  await within(role.send("admission-1", "long task", NO_SIGNAL), "send")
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
  await within(role.send("admission-1", "long task", NO_SIGNAL), "send")
  const gaveUp = AbortSignal.timeout(ABANDON_AFTER_MS)
  await expect(within(role.interrupt(gaveUp), "abandoned interrupt")).rejects.toThrow()
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  await Bun.sleep(LATE_INTERRUPT_ACK_MS * 2)
  expect(role.events().some((event) => event.kind === "exit")).toBe(false)
  await within(role.interrupt(NO_SIGNAL), "usable interrupt")
  await within(role.close(CLOSE_GRACE_MS), "close")
})

test("an interrupt whose waiter gave up fails the session closed, settles its turn as interrupted, and spends no recovery when its late acknowledgement refuses it", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "late-interrupt-refusal" })
  await within(role.send("admission-1", "long task", NO_SIGNAL), "send")
  const gaveUp = AbortSignal.timeout(ABANDON_AFTER_MS)
  await expect(within(role.interrupt(gaveUp), "abandoned interrupt")).rejects.toThrow()
  expect((await exitOf(role)).kind).toBe("exit")
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("interrupted")
  expect(turn.lostToExit).toBe(false)
  expect(turn.error).toContain(
    "role control request was refused after its waiter gave up: nothing to interrupt",
  )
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
  await within(role.send("admission-1", "task", NO_SIGNAL), "send")
  await expect(within(role.interrupt(NO_SIGNAL), "refused interrupt")).rejects.toThrow(
    "refused: role control request: nothing to interrupt",
  )
  expect(turnEventsOf(role)).toEqual([])
  await within(role.close(CLOSE_GRACE_MS), "close")
  expect((await exitOf(role)).kind).toBe("exit")
  expect(turnEventsOf(role)[0]?.outcome).toBe("interrupted")
})

test("a provider failure after a refused interrupt settles the turn as failed, not interrupted", async () => {
  const { role } = await startStub(scratch, { [STUB_MODE]: "refused-interrupt-api-error" })
  await within(role.send("admission-1", "task", NO_SIGNAL), "send")
  await expect(within(role.interrupt(NO_SIGNAL), "refused interrupt")).rejects.toThrow(
    "refused: role control request: nothing to interrupt",
  )
  const turn = await within(role.awaitTurn("admission-1", NO_SIGNAL), "turn")
  expect(turn.outcome).toBe("failed")
  expect(turn.error).toBe("API Error: 529 overloaded")
  await within(role.close(CLOSE_GRACE_MS), "close")
})
