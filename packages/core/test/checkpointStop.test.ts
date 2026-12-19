import { expect, test } from "bun:test"
import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { runLockPath, slugDir, stopRequestPath } from "../src/checkpoint.ts"
import {
  acquireAdmissionLock,
  acquireLock,
  acquireSelfRepairLock,
  admissionIsLive,
  parseLockOwner,
  runLockIsLive,
  selfRepairIsLive,
} from "../src/checkpointLock.ts"
import {
  isStopRequestReason,
  liftAutomaticRepairStop,
  requestStop,
  STOP_SOURCES,
  type StopSource,
  stopRequested,
  stopRequestReason,
  stopRequestReasonSync,
} from "../src/checkpointStop.ts"
import { STOP_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { pidIsLive } from "../src/lockGuard.ts"
import { MAX_LOCK_OWNER_BYTES, RunLocks } from "../src/lockOwner.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { NONEXISTENT_PID, OLD_LOCK_TIME } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-checkpoint-")
let root = ""
const STOP_MARKER_WRITES = 50
/** Reason a legacy timestamp-only or unparsable stop marker yields. */
const UNATTRIBUTED_STOP_REASON = "stop requested from an unidentified source"
/** How a run's start and a delivery settlement take the run lock: a leftover marker is cleared. */
const NEW_WORK = { clearsLeftoverStop: true }

test("a watch refuses to stop or release a lock with an oversized owner record", async () => {
  root = await scratch()
  const slug = "0001-a"
  const runLocks = new RunLocks()
  const release = await acquireLock(root, slug, { runLocks })
  const path = runLockPath(root, slug)
  const original = await Bun.file(path).text()
  const oversized = original.padEnd(MAX_LOCK_OWNER_BYTES + 1)
  await writeFile(path, oversized)
  try {
    const cause = `${path} exceeds ${MAX_LOCK_OWNER_BYTES} bytes`
    await expect(requestStop(root, slug, "watch", runLocks)).rejects.toThrow(cause)
    await expect(release()).rejects.toThrow(cause)
    expect(await stopRequested(root, slug)).toBe(false)
    expect(await Bun.file(path).text()).toBe(oversized)
  } finally {
    await writeFile(path, original)
    await release()
  }
})

test("a watch stop follows a repair into its own admission and resumed run only", async () => {
  root = await scratch()
  const slug = "0001-a"
  const runLocks = new RunLocks()
  const releaseOther = await acquireLock(root, "0002-b")
  const repair = await acquireSelfRepairLock(root, slug, runLocks)
  const admission = await acquireAdmissionLock(root, slug, { allowSelfRepair: true, runLocks })
  try {
    await repair()
    await expect(requestStop(root, "0002-b", "watch", runLocks)).rejects.toThrow(
      "the watch no longer owns the run",
    )
    expect(await stopRequestReason(root, "0002-b")).toBeUndefined()
    await requestStop(root, slug, "watch", runLocks)
    expect(await stopRequestReason(root, slug)).toBe("stop requested from /makina-watch stop")
    const release = await acquireLock(root, slug, { runLocks })
    try {
      await admission()
      await requestStop(root, slug, "dashboard")
      await requestStop(root, slug, "watch", runLocks)
      expect(await stopRequestReason(root, slug)).toBe("stop requested from the dashboard")
    } finally {
      await release()
    }
  } finally {
    await admission()
    await repair()
    await releaseOther()
  }
})

test("a stop request needs a live run and refuses a crashed run's stale lock", async () => {
  root = await scratch()
  await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow(
    "no active Makina run for 0001-a",
  )
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const lock = join(dir, "run.lock")
  await writeFile(lock, JSON.stringify({ pid: NONEXISTENT_PID }))
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow(
    `no active Makina run for 0001-a (stale lock at ${lock})`,
  )
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(false)
  await rm(lock)
  const release = await acquireLock(root, "0001-a")
  try {
    await requestStop(root, "0001-a", "dashboard")
    expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(true)
  } finally {
    await release()
  }
})

test("a failed run's automatic repair is stoppable, and its stop survives the repair's recovery lock", async () => {
  root = await scratch()
  const releaseRepair = await acquireSelfRepairLock(root, "0001-a")
  try {
    await expect(acquireSelfRepairLock(root, "0001-a")).rejects.toThrow(
      "an automatic repair appears active for plan '0001-a'",
    )
    await requestStop(root, "0001-a", "chat")
    // The repair's own recovery and the start of the run it repaired take the run lock; the stop
    // meant for the repair is kept.
    await (await acquireLock(root, "0001-a"))()
    await (await acquireLock(root, "0001-a", NEW_WORK))()
    expect(await stopRequested(root, "0001-a")).toBe(true)
  } finally {
    await releaseRepair()
  }
  expect(await selfRepairIsLive(root, "0001-a")).toBe(false)
  // Once the repair ended, a recovery's run lock still keeps the stop, and a run's start clears it.
  await (await acquireLock(root, "0001-a"))()
  expect(await stopRequested(root, "0001-a")).toBe(true)
  await (await acquireLock(root, "0001-a", NEW_WORK))()
  expect(await stopRequested(root, "0001-a")).toBe(false)
  await expect(requestStop(root, "0001-a", "chat")).rejects.toThrow(
    "no active Makina run for 0001-a",
  )
})

test("an accepted repair lifts only an idle plan's automatic-repair stop", async () => {
  root = await scratch()
  const slug = "0001-a"
  await mkdir(slugDir(root, slug), { recursive: true })
  const write = (source: string) =>
    writeFile(
      stopRequestPath(root, slug),
      `${JSON.stringify({ source, requestedAt: Date.now() })}\n`,
    )
  expect(await liftAutomaticRepairStop(root, slug)).toBe(false)
  await forEachSequentially(["dashboard", "chat", "kill-switch", "unknown"], async (source) => {
    await write(source)
    expect(await liftAutomaticRepairStop(root, slug)).toBe(false)
    expect(await stopRequested(root, slug)).toBe(true)
  })
  await writeFile(stopRequestPath(root, slug), "stop\n")
  expect(await liftAutomaticRepairStop(root, slug)).toBe(false)
  await write("automatic-repair")
  const releaseRepair = await acquireSelfRepairLock(root, slug)
  try {
    expect(await liftAutomaticRepairStop(root, slug)).toBe(false)
    expect(await stopRequested(root, slug)).toBe(true)
  } finally {
    await releaseRepair()
  }
  expect(await liftAutomaticRepairStop(root, slug)).toBe(true)
  expect(await stopRequested(root, slug)).toBe(false)
})

test("a start being admitted refuses a second start, is stoppable, and its stop survives its run lock", async () => {
  root = await scratch()
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(stopRequestPath(root, "0001-a"), "stop\n")
  const releaseAdmission = await acquireAdmissionLock(root, "0001-a")
  try {
    // A marker left by an earlier run is cleared when the start begins.
    expect(await stopRequested(root, "0001-a")).toBe(false)
    expect(await admissionIsLive(root, "0001-a")).toBe(true)
    await expect(acquireAdmissionLock(root, "0001-a")).rejects.toThrow(
      "a start of plan '0001-a' is already being admitted",
    )
    await requestStop(root, "0001-a", "dashboard")
    // The start's own run lock keeps the stop meant for it.
    const releaseRun = await acquireLock(root, "0001-a", NEW_WORK)
    expect(await stopRequested(root, "0001-a")).toBe(true)
    await releaseRun()
  } finally {
    await releaseAdmission()
  }
  expect(await admissionIsLive(root, "0001-a")).toBe(false)
  const releaseRun = await acquireLock(root, "0001-a")
  await expect(acquireAdmissionLock(root, "0001-a")).rejects.toThrow(
    "a makina run appears active for plan '0001-a'",
  )
  await releaseRun()
})

test("releasing an automatic-repair lock never removes another holder's lock", async () => {
  root = await scratch()
  const stale = await acquireSelfRepairLock(root, "0001-a")
  await stale()
  const current = await acquireSelfRepairLock(root, "0001-a")
  await stale()
  expect(await selfRepairIsLive(root, "0001-a")).toBe(true)
  await current()
  expect(await selfRepairIsLive(root, "0001-a")).toBe(false)
})

test.each([
  ["corrupt", "{not json"],
  ["ownerless", JSON.stringify({ pid: "none" })],
])(
  "a stop request against an indeterminate %s stale lock still writes the marker",
  async (_label, owner) => {
    root = await scratch()
    const dir = slugDir(root, "0001-a")
    await mkdir(dir, { recursive: true })
    const lock = join(dir, "run.lock")
    await writeFile(lock, owner)
    await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
    await expect(runLockIsLive(root, "0001-a")).rejects.toThrow("refused: cannot")
    await requestStop(root, "0001-a", "kill-switch")
    expect(await stopRequestReason(root, "0001-a")).toBe(
      `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
    )
    // Acquisition still fails closed on the indeterminate lock rather than replacing it.
    await expect(acquireLock(root, "0001-a")).rejects.toThrow("refused: cannot")
  },
)

test("parseLockOwner keeps a valid pid, a JSON failure and an ownerless record distinct", () => {
  expect(parseLockOwner(JSON.stringify({ pid: 42 }))).toEqual({ pid: 42 })
  const corrupt = parseLockOwner("{not json")
  expect("parseError" in corrupt && corrupt.parseError instanceof SyntaxError).toBe(true)
  for (const text of ["null", "[]", '{"pid":0}', '{"pid":-1}', '{"pid":1.5}', '{"pid":"7"}']) {
    expect(parseLockOwner(text)).toEqual({ ownerless: true })
  }
  expect(parseLockOwner(JSON.stringify({ pid: Number.MAX_SAFE_INTEGER + 1 }))).toEqual({
    ownerless: true,
  })
})

test("an old indeterminate run lock throws its exact cause while a young one stays live", async () => {
  root = await scratch()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const lock = join(dir, "run.lock")
  await writeFile(lock, "{not json")
  expect(await runLockIsLive(root, "0001-a")).toBe(true)
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  const parse = await runLockIsLive(root, "0001-a").catch((error: unknown) => error)
  expect(parse).toBeInstanceOf(Error)
  expect((parse as Error).message).toStartWith(`refused: cannot parse owner of ${lock} (`)
  expect((parse as Error).message).toEndWith("); if no run is active, remove it")
  expect((parse as Error).cause).toBeInstanceOf(SyntaxError)
  await writeFile(lock, JSON.stringify({ pid: "none" }))
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await expect(runLockIsLive(root, "0001-a")).rejects.toThrow(
    `refused: cannot determine owner of ${lock}; if no run is active, remove it`,
  )
})

test("pidIsLive reports a running process as live and a reaped child as dead", async () => {
  expect(pidIsLive(process.pid)).toBe(true)
  const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" })
  await child.exited
  expect(pidIsLive(child.pid)).toBe(false)
})

test("a lock taken to recover or prove a saved run keeps the leftover marker that new work clears, and a stop sent once that work's lock exists survives", async () => {
  root = await scratch()
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(stopRequestPath(root, "0001-a"), "leftover\n")
  await (await acquireLock(root, "0001-a"))()
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(true)
  const release = await acquireLock(root, "0001-a", NEW_WORK)
  try {
    expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(false)
    await requestStop(root, "0001-a", "dashboard")
  } finally {
    await release()
  }
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(true)
})

test("a stop marker names the route that wrote it, and a legacy marker stays a stop", async () => {
  root = await scratch()
  expect(await stopRequestReason(root, "0001-a")).toBeUndefined()
  expect(stopRequestReasonSync(root, "0001-a")).toBeUndefined()
  const release = await acquireLock(root, "0001-a")
  try {
    const expected: Record<StopSource, string> = {
      dashboard: "stop requested from the dashboard",
      chat: `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
      "kill-switch": `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
      "automatic-repair": "stop requested from the automatic repair's own limit",
      watch: "stop requested from /makina-watch stop",
    }
    await forEachSequentially(STOP_SOURCES, async (source) => {
      await requestStop(root, "0001-a", source)
      expect(await stopRequestReason(root, "0001-a")).toBe(expected[source])
      expect(stopRequestReasonSync(root, "0001-a")).toBe(expected[source])
      expect(isStopRequestReason(expected[source])).toBe(true)
    })
  } finally {
    await release()
  }
  await forEachSequentially(
    ["1700000000000\n", "", '{"source":"elsewhere"}', "null"],
    async (legacy) => {
      await writeFile(stopRequestPath(root, "0001-a"), legacy)
      expect(await stopRequestReason(root, "0001-a")).toBe(UNATTRIBUTED_STOP_REASON)
      expect(stopRequestReasonSync(root, "0001-a")).toBe(UNATTRIBUTED_STOP_REASON)
    },
  )
  expect(isStopRequestReason("interrupted: plugin unloaded")).toBe(false)
})

test("stopRequested and stopRequestReason agree on missing, present and unreadable markers", async () => {
  root = await scratch()
  expect(await stopRequested(root, "0001-a")).toBe(false)
  expect(await stopRequestReason(root, "0001-a")).toBeUndefined()
  const release = await acquireLock(root, "0001-a")
  try {
    await requestStop(root, "0001-a", "chat")
    expect(await stopRequested(root, "0001-a")).toBe(true)
    expect(await stopRequestReason(root, "0001-a")).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
  } finally {
    await release()
  }
  // A run directory that is a regular file makes the marker unreadable with ENOTDIR,
  // which both checks must count as an unattributed stop rather than as no stop.
  await mkdir(join(root, ".makina", "factory"), { recursive: true })
  await writeFile(slugDir(root, "0002-b"), "not a directory\n")
  expect(await stopRequested(root, "0002-b")).toBe(true)
  expect(await stopRequestReason(root, "0002-b")).toBe(UNATTRIBUTED_STOP_REASON)
  expect(stopRequestReasonSync(root, "0002-b")).toBe(UNATTRIBUTED_STOP_REASON)
})

test("concurrent polls only ever see no marker or a fully attributed marker", async () => {
  root = await scratch()
  const release = await acquireLock(root, "0001-a")
  try {
    const observed = new Set<string | undefined>()
    let writing = true
    const writes = (async () => {
      await forEachSequentially(Array.from({ length: STOP_MARKER_WRITES }), () =>
        requestStop(root, "0001-a", "dashboard"),
      )
      writing = false
    })()
    const poll = async (): Promise<void> => {
      observed.add(await stopRequestReason(root, "0001-a"))
      observed.add(stopRequestReasonSync(root, "0001-a"))
      if (writing) {
        await poll()
      }
    }
    await Promise.all([writes, poll()])
    expect([...observed].every((reason) => reason !== UNATTRIBUTED_STOP_REASON)).toBe(true)
    expect(observed.has("stop requested from the dashboard")).toBe(true)
    expect(
      (await readdir(slugDir(root, "0001-a"))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([])
  } finally {
    await release()
  }
})

test("a failed stop marker replacement removes its temporary file and rethrows", async () => {
  root = await scratch()
  const release = await acquireLock(root, "0001-a")
  try {
    // A non-empty directory at the marker path makes the final rename fail.
    await mkdir(join(stopRequestPath(root, "0001-a"), "occupied"), { recursive: true })
    await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow()
    expect(
      (await readdir(slugDir(root, "0001-a"))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([])
  } finally {
    await release()
  }
})
