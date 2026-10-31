import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { RoleProcess } from "../src/claude/roleContract.ts"
import { processIdentity } from "../src/claude/roleProcessIdentity.ts"
import {
  killOwnedRoleGroups,
  MAX_PID_RECORD_BYTES,
  PID_RECORD_FILE,
  readPidRecord,
  reapRecordedRoleProcess,
  removePidRecord,
  trackRoleProcess,
  untrackRoleProcess,
  writePidRecord,
} from "../src/claude/roleProcessRegistry.ts"
import { PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { signalProcessGroup, spawnRoleProcess } from "../src/runShell.ts"
import { DEAD_PID } from "./claudeRoleLifecycleFixtures.ts"
import { childExit, OCTAL_MODE_BITS } from "./claudeRoleProcessHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-registry-")
/** A pid no process holds: above the kernel's pid limit on Linux, so kill reports ESRCH. */
const UNUSED = (): never => {
  throw new Error("not used by this test")
}

/** A role stand-in: only its session id and close are meaningful to the registry. */
function fakeRole(
  sessionId: string,
  close: (graceMs: number) => Promise<void> = async () => undefined,
): RoleProcess {
  return {
    sessionId,
    start: UNUSED,
    send: UNUSED,
    awaitTurn: UNUSED,
    events: () => [],
    interrupt: UNUSED,
    close,
    exited: new Promise(() => undefined),
    exiting: () => false,
  }
}

/** Roles a test tracked, untracked after it so a failed test cannot leave a live session id behind. */
const trackedRoles: RoleProcess[] = []
afterEach(() => {
  for (const role of trackedRoles.splice(0)) {
    untrackRoleProcess(role)
  }
})

/** Tracks `role` in the live registry and records it for the afterEach untrack. */
function track(role: RoleProcess): void {
  trackRoleProcess(role)
  trackedRoles.push(role)
}

/** A sleeping process whose command line carries `sessionId`, spawned through the production spawner. */
function sleeper(sessionId: string, cwd: string) {
  return spawnRoleProcess("/bin/sh", ["-c", "sleep 30; :", sessionId], {
    cwd,
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
  })
}

test("a second live role for the same session is refused and the first stays tracked", () => {
  const first = fakeRole(randomUUID())
  const second = fakeRole(first.sessionId)
  track(first)
  expect(() => trackRoleProcess(second)).toThrow(
    `refused: a role process is already live for session ${first.sessionId}`,
  )
  untrackRoleProcess(second)
  expect(() => trackRoleProcess(fakeRole(first.sessionId))).toThrow("already live")
  untrackRoleProcess(first)
})

test("untracking removes only the role that is tracked under the session", () => {
  const tracked = fakeRole(randomUUID())
  const stranger = fakeRole(tracked.sessionId)
  track(tracked)
  untrackRoleProcess(stranger)
  expect(() => trackRoleProcess(stranger)).toThrow("already live")
  untrackRoleProcess(tracked)
  trackRoleProcess(stranger)
  untrackRoleProcess(stranger)
})

test("a pid record round-trips and is private", async () => {
  const stateDir = join(await realpath(await scratch()), "state")
  await mkdir(stateDir)
  const path = join(stateDir, PID_RECORD_FILE)
  expect(await readPidRecord(stateDir)).toBeUndefined()
  const record = { pid: 4242, startTime: "77", sessionId: randomUUID() }
  await writePidRecord(stateDir, record)
  const self = await within(processIdentity(process.pid), "engine identity")
  expect(await readPidRecord(stateDir)).toEqual({
    ...record,
    owner: { pid: process.pid, startTime: self?.startTime ?? "" },
  })
  expect((await stat(path)).mode % OCTAL_MODE_BITS).toBe(PRIVATE_FILE_MODE)
  await removePidRecord(stateDir)
  expect(await readPidRecord(stateDir)).toBeUndefined()
})

test("a malformed pid record is refused and kept unchanged", async () => {
  const stateDir = join(await realpath(await scratch()), "state")
  await mkdir(stateDir)
  await writePidRecord(stateDir, { pid: 1, startTime: "1", sessionId: randomUUID() })
  const path = join(stateDir, PID_RECORD_FILE)
  await writeFile(path, "{not json")
  await expect(readPidRecord(stateDir)).rejects.toThrow("is not JSON")
  expect(await readFile(path, "utf8")).toBe("{not json")
  await writeFile(path, JSON.stringify({ pid: -1, startTime: "1", sessionId: "s" }))
  await expect(readPidRecord(stateDir)).rejects.toThrow("is malformed")
  expect(await readFile(path, "utf8")).toBe(
    JSON.stringify({ pid: -1, startTime: "1", sessionId: "s" }),
  )
})

test("a pid record over its byte bound is refused and kept unchanged", async () => {
  const root = await realpath(await scratch())
  const path = join(root, PID_RECORD_FILE)
  const oversize = `{"pid":${"1".repeat(MAX_PID_RECORD_BYTES)}}`
  await writeFile(path, oversize)
  await expect(readPidRecord(root)).rejects.toThrow(`${path} exceeds ${MAX_PID_RECORD_BYTES} bytes`)
  expect(await readFile(path, "utf8")).toBe(oversize)
})

test("reaping a state directory with no pid record does nothing", async () => {
  const stateDir = join(await realpath(await scratch()), "state")
  expect(await reapRecordedRoleProcess(stateDir)).toBe("none")
})

test("a role whose owning engine is still live is left running and its record kept", async () => {
  const root = await realpath(await scratch())
  const engine = sleeper(randomUUID(), root)
  const child = sleeper(randomUUID(), root)
  const sessionId = randomUUID()
  const engineIdentity = await within(processIdentity(engine.pid ?? 0), "engine identity")
  const identity = await within(processIdentity(child.pid ?? 0), "role identity")
  const record = {
    pid: child.pid ?? 0,
    startTime: identity?.startTime ?? "",
    sessionId,
    owner: { pid: engine.pid ?? 0, startTime: engineIdentity?.startTime ?? "" },
  }
  await writeFile(join(root, PID_RECORD_FILE), JSON.stringify(record))
  expect(await reapRecordedRoleProcess(root)).toBe("owned")
  expect(await processIdentity(child.pid ?? 0)).toBeDefined()
  expect(await readPidRecord(root)).toEqual(record)
  child.kill("SIGKILL")
  engine.kill("SIGKILL")
  await Promise.all([childExit(child), childExit(engine)])
})

test("a role whose owning engine died is an orphan: its group is reaped", async () => {
  const root = await realpath(await scratch())
  const engine = sleeper(randomUUID(), root)
  const engineIdentity = await within(processIdentity(engine.pid ?? 0), "engine identity")
  engine.kill("SIGKILL")
  await childExit(engine)
  const sessionId = randomUUID()
  const child = sleeper(sessionId, root)
  const identity = await within(processIdentity(child.pid ?? 0), "role identity")
  await writeFile(
    join(root, PID_RECORD_FILE),
    JSON.stringify({
      pid: child.pid ?? 0,
      startTime: identity?.startTime ?? "",
      sessionId,
      owner: { pid: engine.pid ?? 0, startTime: engineIdentity?.startTime ?? "" },
    }),
  )
  const exit = within(childExit(child), "orphan exit")
  expect(await reapRecordedRoleProcess(root)).toBe("reaped")
  expect(await exit).toEqual({ code: null, signal: "SIGKILL" })
})

test("a pid record whose process and group are both gone is removed without a signal", async () => {
  const root = await realpath(await scratch())
  const child = spawnRoleProcess("/bin/sh", ["-c", "exec sleep 30", randomUUID()], {
    cwd: root,
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
  })
  const pid = child.pid ?? 0
  const sessionId = randomUUID()
  await writePidRecord(root, { pid, startTime: "1", sessionId })
  child.kill("SIGKILL")
  await childExit(child)
  expect(await reapRecordedRoleProcess(root)).toBe("gone")
  expect(await readPidRecord(root)).toBeUndefined()
})

test("a pid record whose process has a different start time is stale: removed, the process left running", async () => {
  const root = await realpath(await scratch())
  const identity = await processIdentity(process.pid)
  expect(identity).toBeDefined()
  await writePidRecord(root, { pid: process.pid, startTime: "0", sessionId: randomUUID() })
  expect(await reapRecordedRoleProcess(root)).toBe("stale")
  expect(await readPidRecord(root)).toBeUndefined()
  expect(await processIdentity(process.pid)).toBeDefined()
})

test("a pid record matching a live role process reaps its group and removes the record", async () => {
  const root = await realpath(await scratch())
  const sessionId = randomUUID()
  const child = sleeper(sessionId, root)
  const pid = child.pid ?? 0
  const identity = await within(processIdentity(pid), "identity")
  expect(identity).toBeDefined()
  await writePidRecord(root, { pid, startTime: identity?.startTime ?? "", sessionId })
  const exit = within(childExit(child), "reaped exit")
  expect(await reapRecordedRoleProcess(root)).toBe("reaped")
  expect(await exit).toEqual({ code: null, signal: "SIGKILL" })
  expect(await readPidRecord(root)).toBeUndefined()
})

test("a pid record that names a live process of another session is stale and is not signalled", async () => {
  const root = await realpath(await scratch())
  const child = sleeper(randomUUID(), root)
  const pid = child.pid ?? 0
  const identity = await within(processIdentity(pid), "identity")
  await writePidRecord(root, { pid, startTime: identity?.startTime ?? "", sessionId: randomUUID() })
  expect(await reapRecordedRoleProcess(root)).toBe("stale")
  expect(await processIdentity(pid)).toBeDefined()
  child.kill("SIGKILL")
  await childExit(child)
})

test("a forced exit kills the role groups this engine owns and leaves another engine's role running", async () => {
  const stateRoot = await realpath(await scratch())
  const ownId = randomUUID()
  const ownDir = join(stateRoot, ownId)
  await mkdir(ownDir)
  const own = sleeper(ownId, ownDir)
  const ownIdentity = await within(processIdentity(own.pid ?? 0), "own identity")
  await writePidRecord(ownDir, {
    pid: own.pid ?? 0,
    startTime: ownIdentity?.startTime ?? "",
    sessionId: ownId,
  })
  const otherId = randomUUID()
  const otherDir = join(stateRoot, otherId)
  await mkdir(otherDir)
  const other = sleeper(otherId, otherDir)
  const otherIdentity = await within(processIdentity(other.pid ?? 0), "other identity")
  await writeFile(
    join(otherDir, PID_RECORD_FILE),
    JSON.stringify({
      pid: other.pid ?? 0,
      startTime: otherIdentity?.startTime ?? "",
      sessionId: otherId,
      owner: { pid: 1, startTime: "1" },
    }),
  )
  const ownExit = within(childExit(own), "own exit")
  await killOwnedRoleGroups(stateRoot)
  expect(await ownExit).toEqual({ code: null, signal: "SIGKILL" })
  expect(await processIdentity(other.pid ?? 0)).toBeDefined()
  other.kill("SIGKILL")
  await childExit(other)
})

test("a forced exit skips a recorded process whose identity no longer matches, and reports a record it cannot read", async () => {
  const stateRoot = await realpath(await scratch())
  const sessionId = randomUUID()
  const dir = join(stateRoot, sessionId)
  await mkdir(dir)
  const child = sleeper(sessionId, dir)
  await writePidRecord(dir, { pid: child.pid ?? 0, startTime: "0", sessionId })
  await killOwnedRoleGroups(stateRoot)
  expect(await processIdentity(child.pid ?? 0)).toBeDefined()
  child.kill("SIGKILL")
  await childExit(child)
  const malformed = join(stateRoot, randomUUID())
  await mkdir(malformed)
  await writeFile(join(malformed, PID_RECORD_FILE), "{not json")
  await expect(killOwnedRoleGroups(stateRoot)).rejects.toThrow(
    "1 role process group(s) could not be killed",
  )
})

test("signalling a group with no process is success", () => {
  expect(signalProcessGroup(DEAD_PID, "SIGKILL")).toBeUndefined()
})

test("identity of a pid with no process is absent", async () => {
  expect(await processIdentity(DEAD_PID)).toBeUndefined()
})
