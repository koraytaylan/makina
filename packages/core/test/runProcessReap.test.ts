import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { noop } from "../src/noop.ts"
import { reapProcesses, reapRunProcesses } from "../src/runProcessReap.ts"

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

test("kills a detached process by its variable even after it left the run's directory", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "makina-reap-scratch-"))
  const elsewhere = await mkdtemp(join(tmpdir(), "makina-reap-elsewhere-"))
  const variable = { name: "MAKINA_REAP_TEST_SCRATCH", value: scratch }
  const child = spawn("sleep", ["600"], {
    cwd: elsewhere,
    detached: true,
    stdio: "ignore",
    env: { ...hostEnvironment(), [variable.name]: variable.value },
  })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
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
