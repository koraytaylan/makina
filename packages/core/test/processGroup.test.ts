import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { BASH_PROGRAM } from "../src/execution.ts"
import { hasLinuxKernel, hostPlatform } from "../src/hostPlatform.ts"
import { processGroupAlive, signalProcessGroup } from "../src/processGroup.ts"
import { pollUntil } from "./timing.ts"

/** A pid no process holds: the group it would name is empty. */
const EMPTY_GROUP_PID = 2_147_483_646

test("a detached group is alive until it is killed, then reports empty", async () => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
  const { pid } = child
  if (pid === undefined) {
    throw new Error("sleep did not start")
  }
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  expect(processGroupAlive(pid)).toBe(true)
  expect(signalProcessGroup(pid, "SIGKILL")).toBeUndefined()
  await exited
  expect(processGroupAlive(pid)).toBe(false)
})

test("signalling an empty group is success, and the group is reported absent", () => {
  expect(signalProcessGroup(EMPTY_GROUP_PID, "SIGKILL")).toBeUndefined()
  expect(processGroupAlive(EMPTY_GROUP_PID)).toBe(false)
})

/**
 * A shell that starts a child in a process group of its own, prints the child's pid, then becomes a program
 * that never awaits it: once the child ends, its group holds one process that has ended and nothing else.
 */
const UNAWAITED_CHILD = "set -m; (sleep 0.1) & echo $!; exec sleep 30"

/** The state letter of a process that has ended and awaits its parent. */
const ENDED = "Z"
/** How long the child may take to end: far longer than its tenth of a second. */
const ENDED_WAIT = { attempts: 100, intervalMs: 50 }

/** The state letter of process `pid`, from `/proc` on Linux and `ps` elsewhere; empty when no process has it. */
function processState(pid: number): string {
  if (hasLinuxKernel(hostPlatform())) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      return stat.slice(stat.lastIndexOf(")") + 2).charAt(0)
    } catch {
      return ""
    }
  }
  return spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
    .stdout.trim()
    .charAt(0)
}

test("a group whose only member has ended without being awaited is signalled without a failure", async () => {
  const parent = spawn(BASH_PROGRAM, ["-c", UNAWAITED_CHILD], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  })
  try {
    const [line] = await once(parent.stdout, "data")
    const child = Number(String(line).trim())
    expect(Number.isSafeInteger(child) && child > 0).toBe(true)
    expect(await pollUntil(() => processState(child) === ENDED, ENDED_WAIT)).toBe(true)
    // macOS refuses this signal as it would refuse another user's group; the process list tells them apart.
    expect(signalProcessGroup(child, "SIGKILL")).toBeUndefined()
    // Until its parent awaits it, the ended child is still a member, on either system.
    expect(processGroupAlive(child)).toBe(true)
  } finally {
    parent.kill("SIGKILL")
  }
})
