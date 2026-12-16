import { describe, expect, spyOn, test } from "bun:test"
import { spawn } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { errorCode } from "../src/errorMessage.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { hasLinuxKernel, hostPlatform } from "../src/hostPlatform.ts"
import { noop } from "../src/noop.ts"
import { reapProcesses, reapRunProcesses } from "../src/runProcessReap.ts"
import { scratchDirectories } from "./execution.ts"

/** A long sleep started in `cwd`, whose exit the test can await. */
function sleeper(cwd: string): { pid: number; exited: Promise<void> } {
  const child = spawn("sleep", ["600"], { cwd, stdio: "ignore" })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  if (child.pid === undefined) {
    throw new Error("sleep did not start")
  }
  return { pid: child.pid, exited }
}

const NOOP_LOG = noop

test("kills every live process started inside the run's directory", async () => {
  const run = await mkdtemp(join(tmpdir(), "makina-reap-run-"))
  const inside = sleeper(run)
  try {
    const result = await reapRunProcesses(run, NOOP_LOG, -1)
    expect(result.survivors).toEqual([])
    expect(result.killed).toBeGreaterThanOrEqual(1)
    await inside.exited
  } finally {
    await rm(run, { recursive: true, force: true })
  }
})

test("kills a process whose working directory was removed", async () => {
  const run = await mkdtemp(join(tmpdir(), "makina-reap-deleted-"))
  const orphan = sleeper(run)
  await rm(run, { recursive: true, force: true })
  // The kernel reports the removed directory with a " (deleted)" suffix; the sweep matches it under the run's path.
  const result = await reapRunProcesses(run, NOOP_LOG, -1)
  expect(result.killed).toBeGreaterThanOrEqual(1)
  expect(result.survivors).toEqual([])
  await orphan.exited
})

test("leaves a process outside the run's directory alone", async () => {
  const run = await mkdtemp(join(tmpdir(), "makina-reap-run-"))
  const other = await mkdtemp(join(tmpdir(), "makina-reap-other-"))
  const unrelated = sleeper(other)
  try {
    const result = await reapRunProcesses(run, NOOP_LOG, -1)
    expect(result.killed).toBe(0)
    expect(result.survivors).toEqual([])
    // Still alive: signal 0 succeeds for a running process.
    expect(() => process.kill(unrelated.pid, 0)).not.toThrow()
  } finally {
    process.kill(unrelated.pid, "SIGKILL")
    await unrelated.exited
    await rm(run, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  }
})

/** A long sleep in its own process group, started in `cwd` and carrying `variable`. */
function detachedCarrier(
  cwd: string,
  variable: { name: string; value: string },
): { pid: number; exited: Promise<void> } {
  const child = spawn("sleep", ["600"], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: { ...hostEnvironment(), [variable.name]: variable.value },
  })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  return { pid: child.pid ?? 0, exited }
}

describe.skipIf(!hasLinuxKernel(hostPlatform()))("where /proc shows each environment", () => {
  test("kills a detached process by its variable even after it left the run's directory", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "makina-reap-scratch-"))
    const elsewhere = await mkdtemp(join(tmpdir(), "makina-reap-elsewhere-"))
    const variable = { name: "MAKINA_REAP_TEST_SCRATCH", value: scratch }
    const { exited } = detachedCarrier(elsewhere, variable)
    try {
      const result = await reapProcesses("scratch", { variable }, noop, -1)
      expect(result.killed).toBeGreaterThanOrEqual(1)
      expect(result.survivors).toEqual([])
      await exited
    } finally {
      await rm(scratch, { recursive: true, force: true })
      await rm(elsewhere, { recursive: true, force: true })
    }
  })
})

/** Execute but no read permission: a process that runs such a program is not dumpable, so its own user cannot read it. */
const EXECUTE_ONLY_MODE = 0o111
const reapScratch = scratchDirectories("makina-reap-unreadable-")

describe.skipIf(!hasLinuxKernel(hostPlatform()))(
  "where /proc refuses a read of this user's process",
  () => {
    test("a sweep by variable that cannot read a process of this user reports itself as not done", async () => {
      const fs: { readdir: (path: string) => Promise<string[]> } = await import("node:fs/promises")
      const scratch = await reapScratch()
      const sleep = join(scratch, "sleep")
      await copyFile("/bin/sleep", sleep)
      await chmod(sleep, EXECUTE_ONLY_MODE)
      const variable = { name: "MAKINA_REAP_TEST_SCRATCH", value: scratch }
      const child = spawn(sleep, ["600"], {
        cwd: scratch,
        detached: true,
        stdio: "ignore",
        env: { ...hostEnvironment(), [variable.name]: variable.value },
      })
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      const logged: string[] = []
      // The sweep names only the first unreadable process. Other processes on the runner can precede ours.
      const listing = spyOn(fs, "readdir")
      try {
        const { pid } = child
        if (pid === undefined) {
          throw new Error("execute-only sleep did not start")
        }
        listing.mockResolvedValueOnce([String(pid)])
        const result = await reapProcesses("scratch", { variable }, (line) => logged.push(line), -1)
        expect(listing).toHaveBeenCalledWith("/proc")
        expect(result).toEqual({ killed: 0, survivors: [] })
        expect(logged).toEqual([
          expect.stringContaining(
            `process sweep of scratch could not finish: 1 process of this user could not be read, first process ${pid} could not be read: `,
          ),
        ])
        expect(() => process.kill(pid, 0)).not.toThrow()
      } finally {
        listing.mockRestore()
        child.kill("SIGKILL")
        await exited
      }
    })
  },
)

const ALL_DIGITS = /^\d+$/u

/**
 * A live process of another user whose `/proc/<pid>/status` this user may not read, as under a `/proc` mounted with
 * `hidepid=1`; undefined where no such process is seen, as on a `/proc` that shows every process's status.
 */
function hiddenProcessOfAnotherUser(): number | undefined {
  if (!hasLinuxKernel(hostPlatform())) {
    return undefined
  }
  const pids = readdirSync("/proc").filter((entry) => ALL_DIGITS.test(entry))
  return pids.map(Number).find((pid) => {
    try {
      readFileSync(join("/proc", String(pid), "status"), "utf8")
      return false
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(errorCode(error))) {
        return false
      }
    }
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      return errorCode(error) === "EPERM"
    }
  })
}

const hiddenPid = hiddenProcessOfAnotherUser()

describe.skipIf(hiddenPid === undefined)("where /proc hides another user's process", () => {
  test("a sweep leaves another user's process out and does not call itself unfinished for it", async () => {
    const scratch = await reapScratch()
    const logged: string[] = []
    const result = await reapProcesses(
      "scratch",
      { directory: scratch, variable: { name: "MAKINA_REAP_TEST_SCRATCH", value: scratch } },
      (line) => logged.push(line),
      -1,
    )
    expect(result.survivors).toEqual([])
    expect(logged.filter((line) => line.includes(`process ${hiddenPid} `))).toEqual([])
  })
})

describe.skipIf(hostPlatform() !== "macos")("on macOS", () => {
  test("a sweep by variable reports itself as not done and kills nothing", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "makina-reap-elsewhere-"))
    const variable = { name: "MAKINA_REAP_TEST_SCRATCH", value: elsewhere }
    const carrier = detachedCarrier(elsewhere, variable)
    const logged: string[] = []
    try {
      const result = await reapProcesses("scratch", { variable }, (line) => logged.push(line), -1)
      expect(result).toEqual({ killed: 0, survivors: [] })
      expect(logged).toEqual([
        `process sweep of scratch could not finish: macOS shows no process's environment, so the processes carrying ${variable.name} cannot be found`,
      ])
      expect(() => process.kill(carrier.pid, 0)).not.toThrow()
    } finally {
      process.kill(carrier.pid, "SIGKILL")
      await carrier.exited
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  test("a sweep of a directory lsof cannot name exactly reports itself as not done and kills nothing", async () => {
    const parent = await mkdtemp(join(tmpdir(), "makina-reap-run-"))
    const run = join(parent, "rün")
    await mkdir(run)
    const inside = sleeper(run)
    const logged: string[] = []
    try {
      const result = await reapRunProcesses(run, (line) => logged.push(line), -1)
      expect(result).toEqual({ killed: 0, survivors: [] })
      expect(logged).toEqual([
        `process sweep of ${run} could not finish: lsof cannot name ${await realpath(run)} exactly, so the processes working in it cannot be found`,
      ])
      expect(() => process.kill(inside.pid, 0)).not.toThrow()
    } finally {
      process.kill(inside.pid, "SIGKILL")
      await inside.exited
      await rm(parent, { recursive: true, force: true })
    }
  })
})
