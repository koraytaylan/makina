import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { setsidCommand } from "@makina/core/test/newSession.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { processIdentity } from "../src/roleProcessIdentity.ts"
import {
  killOwnedRoleGroups,
  readPidRecord,
  reapRecordedRoleProcess,
  writePidRecord,
} from "../src/roleProcessRegistry.ts"
import { isZombie } from "./claudeProcessFixture.ts"
import { childExit } from "./claudeRoleProcessHarness.ts"

const scratch = scratchDirectories("claude-role-groups-")

/** Zombie groups a test started, ended after it whatever its outcome. */
const zombies: ZombieGroup[] = []

afterEach(async () => {
  await forEachSequentially(zombies.splice(0), async ({ pid, parent, exited }) => {
    signalProcessGroup(pid, "SIGKILL")
    parent.kill("SIGKILL")
    await within(exited, "zombie parent exit")
  })
})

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
 * Seconds the zombie leader's parent stays alive without reaping it, longer than any zombie test: the parent
 * `exec`s `sleep`, which never waits, so the leader stays a zombie until the test kills the parent and init
 * reaps it. A group keeps its zombie leader until then, so each test ends the parent itself.
 */
const ZOMBIE_HOLD_SECONDS = 60
/**
 * Bound on one zombie test: the leader file, the zombie state, the child's end and the group's end are each
 * polled for about five seconds, so Bun's default five seconds cut a test short under load.
 */
const ZOMBIE_TEST_TIMEOUT_MS = 20_000

/** A zombie role's group and the parent that holds its leader unreaped. */
interface ZombieGroup {
  /** The zombie leader's pid, which is also its process group's id. */
  pid: number
  /** The leader's background child, the one live member of the group. */
  child: number
  sessionId: string
  parent: SpawnedRole
  exited: Promise<unknown>
}

/** Reads a pid a fixture shell writes, once the file holds a whole line. */
async function writtenPid(file: string, what: string): Promise<number> {
  const written = await pollUntil(() => {
    try {
      return readFileSync(file, "utf8").endsWith("\n")
    } catch {
      return false
    }
  }, LEADER_FILE_BUDGET)
  if (!written) {
    throw new Error(`the zombie fixture never wrote ${what}`)
  }
  return Number(readFileSync(file, "utf8"))
}

/** Whether no process has the pid `pid` any longer, a zombie included. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

/**
 * A role whose leader is a real zombie. The leader starts a background child in its own process group, writes
 * the child's pid to `$1` and exits; its parent `sh` writes the leader's pid to `$0` and then `exec`s `sleep`,
 * which holds the zombie unreaped until the test kills it. (A parent shell would reap its background job itself.)
 */
async function zombieLeaderGroup(root: string): Promise<ZombieGroup> {
  const pidFile = join(root, "leader")
  const childFile = join(root, "child")
  const parent = spawnRoleProcess(
    "/bin/sh",
    [
      "-c",
      `${setsidCommand()} sh -c 'sleep 30 & echo $! > "$0"; exit 0' "$1" & echo $! > "$0"; exec sleep ${ZOMBIE_HOLD_SECONDS}`,
      pidFile,
      childFile,
    ],
    { cwd: root, env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]) },
  )
  // Attached at spawn: the parent may exit on its own before a test ends the wait.
  const exited = childExit(parent)
  const pid = await writtenPid(pidFile, "its leader's pid")
  const group: ZombieGroup = { pid, child: 0, sessionId: randomUUID(), parent, exited }
  zombies.push(group)
  group.child = await writtenPid(childFile, "its child's pid")
  if (!(await pollUntil(() => isZombie(pid), LEADER_FILE_BUDGET))) {
    throw new Error("the zombie fixture's leader never became a zombie")
  }
  return group
}

/**
 * Ends the zombie's parent once the group's child is gone, which only a signal to the group ends, so init reaps
 * the zombie leader and the group can end.
 */
async function releaseZombieOnceChildGone({ child, parent, exited }: ZombieGroup): Promise<void> {
  if (!(await pollUntil(() => processGone(child), GROUP_VANISH_BUDGET))) {
    throw new Error("the zombie role's child was never signalled")
  }
  parent.kill("SIGKILL")
  await within(exited, "zombie parent exit")
}

test(
  "a role whose leader is a zombie is reaped with its group, so the surviving child is signalled",
  async () => {
    const root = await realpath(await scratch())
    const zombie = await zombieLeaderGroup(root)
    const { pid, sessionId } = zombie
    expect(await isZombie(pid)).toBe(true)
    expect((await processIdentity(pid))?.commandLine).toBe("")
    expect(groupExists(pid)).toBe(true)
    const identity = await within(processIdentity(pid), "zombie identity")
    await writePidRecord(root, { pid, startTime: identity?.startTime ?? "", sessionId })
    // The reap waits for its group, which keeps the zombie leader until the parent is gone.
    const reaping = reapRecordedRoleProcess(root)
    await releaseZombieOnceChildGone(zombie)
    expect(await within(reaping, "the zombie role's reap")).toBe("reaped")
    expect(groupExists(pid)).toBe(false)
    expect(await readPidRecord(root)).toBeUndefined()
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)

test(
  "a zombie leader whose start time no longer matches is stale: its group is not signalled",
  async () => {
    const root = await realpath(await scratch())
    const { pid, child, sessionId } = await zombieLeaderGroup(root)
    await writePidRecord(root, { pid, startTime: "0", sessionId })
    expect(await reapRecordedRoleProcess(root)).toBe("stale")
    expect(await readPidRecord(root)).toBeUndefined()
    expect(groupExists(pid)).toBe(true)
    expect(processGone(child)).toBe(false)
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)

test(
  "a forced exit kills the group of a role whose leader is a zombie",
  async () => {
    const stateRoot = await realpath(await scratch())
    const dir = join(stateRoot, randomUUID())
    await mkdir(dir)
    const zombie = await zombieLeaderGroup(dir)
    const { pid, sessionId } = zombie
    const identity = await within(processIdentity(pid), "zombie identity")
    await writePidRecord(dir, { pid, startTime: identity?.startTime ?? "", sessionId })
    expect(groupExists(pid)).toBe(true)
    await killOwnedRoleGroups(stateRoot)
    await releaseZombieOnceChildGone(zombie)
    expect(await pollUntil(() => !groupExists(pid), GROUP_VANISH_BUDGET)).toBe(true)
  },
  ZOMBIE_TEST_TIMEOUT_MS,
)
