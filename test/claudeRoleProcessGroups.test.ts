import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  killOwnedRoleGroups,
  processIdentity,
  readPidRecord,
  reapRecordedRoleProcess,
  writePidRecord,
} from "../src/claude/roleProcessRegistry.ts"
import { spawnRoleProcess } from "../src/runShell.ts"
import { childExit } from "./claudeRoleProcessHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-groups-")
/** Polls for a process group's disappearance, about two seconds. */
const GROUP_VANISH_BUDGET = { attempts: 200, intervalMs: 10 }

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
