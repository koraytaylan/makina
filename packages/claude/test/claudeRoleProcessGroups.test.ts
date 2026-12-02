import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { PROC_ROOT, processIdentity } from "../src/roleProcessIdentity.ts"
import {
  killOwnedRoleGroups,
  readPidRecord,
  reapRecordedRoleProcess,
  writePidRecord,
} from "../src/roleProcessRegistry.ts"
import { childExit } from "./claudeRoleProcessHarness.ts"

const scratch = scratchDirectories("claude-role-groups-")
/** Polls for a process group's disappearance, about five seconds. */
const GROUP_VANISH_BUDGET = { attempts: 500, intervalMs: 10 }

/** Whether any process still belongs to process group `pgid` (signal 0 finds it). */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/** A role whose leader exited while its background child keeps the process group alive. */
async function leaderlessGroup(root: string): Promise<{ pid: number; sessionId: string }> {
  const sessionId = randomUUID()
  const leader = spawnRoleProcess("/bin/sh", ["-c", "sleep 30 & :", sessionId], {
    cwd: root,
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
  })
  const pid = leader.pid ?? 0
  await within(childExit(leader), "leader exit")
  return { pid, sessionId }
}

test("a role whose leader exited but whose group still has a child is reaped with the group", async () => {
  const root = await realpath(await scratch())
  const { pid, sessionId } = await leaderlessGroup(root)
  expect(await processIdentity(pid)).toBeUndefined()
  expect(groupExists(pid)).toBe(true)
  await writePidRecord(root, { pid, startTime: "1", sessionId })
  expect(await reapRecordedRoleProcess(root)).toBe("reaped")
  expect(groupExists(pid)).toBe(false)
  expect(await readPidRecord(root)).toBeUndefined()
})

test("a forced exit kills the surviving group of a role whose leader exited", async () => {
  const stateRoot = await realpath(await scratch())
  const dir = join(stateRoot, randomUUID())
  await mkdir(dir)
  const { pid, sessionId } = await leaderlessGroup(dir)
  expect(groupExists(pid)).toBe(true)
  await writePidRecord(dir, { pid, startTime: "1", sessionId })
  await killOwnedRoleGroups(stateRoot)
  expect(await pollUntil(() => !groupExists(pid), GROUP_VANISH_BUDGET)).toBe(true)
})

type SpawnedRole = ReturnType<typeof spawnRoleProcess>

/** Polls, about five seconds, for a file a zombie role's parent writes its leader's pid into. */
const LEADER_FILE_BUDGET = { attempts: 500, intervalMs: 10 }
/**
 * Seconds the zombie leader's parent stays alive without reaping it: the parent `exec`s `sleep`, which never
 * waits, so the leader stays a zombie until this window ends and init reaps it. A group keeps its zombie
 * leader until then, so a reap's group settles only once this window has passed.
 */
const ZOMBIE_HOLD_SECONDS = 3
/**
 * Bound on one zombie test: the leader file and the zombie state are each polled for about five seconds and
 * the group settles only after the zombie hold, so Bun's default five seconds cut a test short under load.
 */
const ZOMBIE_TEST_TIMEOUT_MS = 20_000

/** Whether `pid`'s /proc stat record reports the zombie state. */
function isZombie(pid: number): boolean {
  try {
    const stat = readFileSync(join(PROC_ROOT, String(pid), "stat"), "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")
  } catch {
    return false
  }
}

/**
 * A role whose leader is a real zombie. The leader starts a background child in its own process group and
 * exits; its parent `sh` writes the leader's pid to `$0` and then `exec`s `sleep`, which holds the
 * zombie unreaped for {@link ZOMBIE_HOLD_SECONDS}. (A parent shell would reap its background job itself.)
 */
async function zombieLeaderGroup(
  root: string,
): Promise<{ pid: number; sessionId: string; parent: SpawnedRole; exited: Promise<unknown> }> {
  const pidFile = join(root, "leader")
  const parent = spawnRoleProcess(
    "/bin/sh",
    [
      "-c",
      `setsid sh -c 'sleep 30 & exit 0' & echo $! > "$0"; exec sleep ${ZOMBIE_HOLD_SECONDS}`,
      pidFile,
    ],
    { cwd: root, env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]) },
  )
  // Attached at spawn: the parent may exit on its own before a test ends the wait.
  const exited = childExit(parent)
  const written = await pollUntil(() => {
    try {
      return readFileSync(pidFile, "utf8").endsWith("\n")
    } catch {
      return false
    }
  }, LEADER_FILE_BUDGET)
  if (!written) {
    throw new Error("the zombie leader's parent never wrote its pid")
  }
  const pid = Number(readFileSync(pidFile, "utf8"))
  await pollUntil(() => isZombie(pid), LEADER_FILE_BUDGET)
  return { pid, sessionId: randomUUID(), parent, exited }
}

test(
  "a role whose leader is a zombie is reaped with its group, so the surviving child is signalled",
  async () => {
    const root = await realpath(await scratch())
    const { pid, sessionId, parent, exited } = await zombieLeaderGroup(root)
    expect(isZombie(pid)).toBe(true)
    expect((await processIdentity(pid))?.commandLine).toBe("")
    expect(groupExists(pid)).toBe(true)
    const identity = await within(processIdentity(pid), "zombie identity")
    await writePidRecord(root, { pid, startTime: identity?.startTime ?? "", sessionId })
    expect(await reapRecordedRoleProcess(root)).toBe("reaped")
    expect(groupExists(pid)).toBe(false)
    expect(await readPidRecord(root)).toBeUndefined()
    parent.kill("SIGKILL")
    await within(exited, "zombie parent exit")
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)

test(
  "a zombie leader whose start time no longer matches is stale: its group is not signalled",
  async () => {
    const root = await realpath(await scratch())
    const { pid, sessionId, parent, exited } = await zombieLeaderGroup(root)
    await writePidRecord(root, { pid, startTime: "0", sessionId })
    expect(await reapRecordedRoleProcess(root)).toBe("stale")
    expect(await readPidRecord(root)).toBeUndefined()
    expect(groupExists(pid)).toBe(true)
    // Cleanup: the group is still the test's own, so it is signalled directly, then the parent is ended.
    signalProcessGroup(pid, "SIGKILL")
    expect(await pollUntil(() => !groupExists(pid), GROUP_VANISH_BUDGET)).toBe(true)
    parent.kill("SIGKILL")
    await within(exited, "zombie parent exit")
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)

test(
  "a forced exit kills the group of a role whose leader is a zombie",
  async () => {
    const stateRoot = await realpath(await scratch())
    const dir = join(stateRoot, randomUUID())
    await mkdir(dir)
    const { pid, sessionId, parent, exited } = await zombieLeaderGroup(dir)
    const identity = await within(processIdentity(pid), "zombie identity")
    await writePidRecord(dir, { pid, startTime: identity?.startTime ?? "", sessionId })
    expect(groupExists(pid)).toBe(true)
    await killOwnedRoleGroups(stateRoot)
    expect(await pollUntil(() => !groupExists(pid), GROUP_VANISH_BUDGET)).toBe(true)
    parent.kill("SIGKILL")
    await within(exited, "zombie parent exit")
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)
