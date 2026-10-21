import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import {
  APPROVAL_STOP_REASON,
  approvalControlDir,
  approvalStopPath,
  liveApprovals,
  requestApprovalStop,
  startApprovalControl,
  writeApprovalLock,
} from "../src/approvalControl.ts"
import { gitOk } from "../src/git.ts"

/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
const POLLING = { pollIntervalMs: POLL_INTERVAL_MS }
/** A mode modulo this keeps only the group and other permission bits. */
const GROUP_AND_OTHER_MODULUS = 0o100
const WAIT_ATTEMPTS = 200
/** Largest Linux pid limit plus one: no process can own it, so its lock is dead. */
const UNUSED_PID = 4_194_305
/** Mirrors the module's bound on recreating a concurrently removed directory. */
const LOCK_ATTEMPTS = 3
const originalStateHome = process.env.XDG_STATE_HOME
let stateHome = ""
const root = "/checkout/approval-control"

beforeEach(async () => {
  stateHome = await mkdtemp(join(tmpdir(), "makina-approval-state-"))
  process.env.XDG_STATE_HOME = stateHome
})

afterEach(async () => {
  if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalStateHome
  await rm(stateHome, { recursive: true, force: true })
})

async function aborted(signal: AbortSignal, attempts = WAIT_ATTEMPTS): Promise<boolean> {
  if (signal.aborted || attempts === 0) return signal.aborted
  await Bun.sleep(POLL_INTERVAL_MS)
  return aborted(signal, attempts - 1)
}

test("the kill switch's stop marker aborts a registered approval and dispose releases it", async () => {
  const control = await startApprovalControl(root, new AbortController().signal, POLLING)
  expect(approvalControlDir(root).startsWith(stateHome)).toBe(true)
  const [live, ...others] = await liveApprovals(root)
  expect(others).toEqual([])
  expect(live?.lockError).toBeUndefined()
  if (!live) throw new Error("registered approval is not listed")
  expect(control.signal.aborted).toBe(false)
  await requestApprovalStop(root, live.token)
  expect(await aborted(control.signal)).toBe(true)
  expect((control.signal.reason as Error).message).toBe(APPROVAL_STOP_REASON)
  await control.dispose()
  await control.dispose()
  expect(await liveApprovals(root)).toEqual([])
  expect(await Bun.file(approvalStopPath(root, live.token)).exists()).toBe(false)
  await expect(requestApprovalStop(root, live.token)).rejects.toThrow("already finished")
  // The last approval leaves no empty per-repository directory behind.
  await expect(readdir(approvalControlDir(root))).rejects.toThrow("ENOENT")
})

test("the parent signal aborts an approval, including one aborted before registration", async () => {
  const parent = new AbortController()
  const control = await startApprovalControl(root, parent.signal, POLLING)
  parent.abort(new Error("plugin unloaded"))
  expect((control.signal.reason as Error).message).toBe("plugin unloaded")
  await control.dispose()
  const early = await startApprovalControl(root, parent.signal, POLLING)
  expect(early.signal.aborted).toBe(true)
  await early.dispose()
})

test("dead locks are skipped and unverifiable locks fail toward stopping", async () => {
  expect(await liveApprovals(root)).toEqual([])
  const directory = approvalControlDir(root)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "dead.lock"), `${JSON.stringify({ pid: UNUSED_PID })}\n`)
  await writeFile(join(directory, "dead.stop"), "")
  await writeFile(join(directory, "corrupt.lock"), "{")
  await writeFile(join(directory, "ownerless.lock"), "{}")
  await writeFile(join(directory, "negative.lock"), `${JSON.stringify({ pid: -1 })}\n`)
  await writeFile(join(directory, "null.lock"), "null")
  await writeFile(join(directory, "unrelated.stop"), "")
  const live = (await liveApprovals(root)).toSorted((left, right) =>
    left.token.localeCompare(right.token),
  )
  expect(live.map((approval) => approval.token)).toEqual([
    "corrupt",
    "negative",
    "null",
    "ownerless",
  ])
  expect(live[0]?.lockError).toContain("cannot parse")
  // Every lock without a valid owner pid shares the run-lock owner rule.
  for (const ownerless of live.slice(1))
    expect(ownerless.lockError).toContain("cannot determine the owner")
  // The dead owner's lock and marker are reaped; unverifiable locks and unrelated files stay.
  expect((await readdir(directory)).toSorted()).toEqual([
    "corrupt.lock",
    "negative.lock",
    "null.lock",
    "ownerless.lock",
    "unrelated.stop",
  ])
})

test("reaping the last dead lock leaves no empty per-repository directory", async () => {
  const directory = approvalControlDir(root)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "dead.lock"), `${JSON.stringify({ pid: UNUSED_PID })}\n`)
  expect(await liveApprovals(root)).toEqual([])
  await expect(readdir(directory)).rejects.toThrow("ENOENT")
})

test("a lock write racing another approval's empty-directory cleanup recreates the directory", async () => {
  const directory = approvalControlDir(root)
  let removals = 0
  await writeApprovalLock(root, "racing", async () => {
    // A concurrent dispose removes the empty directory once, between creation and the lock write.
    if (removals === 0) await rm(directory, { recursive: true })
    removals += 1
  })
  expect(removals).toBe(2)
  expect(await readdir(directory)).toEqual(["racing.lock"])
  const [live] = await liveApprovals(root)
  expect(live).toEqual({ token: "racing" })
})

test("lock registration stops retrying a persistently removed directory and keeps other errors", async () => {
  const directory = approvalControlDir(root)
  let removals = 0
  await expect(
    writeApprovalLock(root, "vanishing", async () => {
      removals += 1
      await rm(directory, { recursive: true, force: true })
    }),
  ).rejects.toThrow("ENOENT")
  expect(removals).toBe(LOCK_ATTEMPTS)
  await writeApprovalLock(root, "taken")
  await expect(writeApprovalLock(root, "taken")).rejects.toThrow("EEXIST")
})

test("a stop for an approval finished beside a live one leaves no orphan marker", async () => {
  const finished = await startApprovalControl(root, new AbortController().signal, POLLING)
  const [{ token }] = await liveApprovals(root)
  const other = await startApprovalControl(root, new AbortController().signal, POLLING)
  await finished.dispose()
  await expect(requestApprovalStop(root, token)).rejects.toThrow("already finished")
  // Only the live approval's lock remains, and it was not stopped.
  const entries = await readdir(approvalControlDir(root))
  expect(entries).toHaveLength(1)
  expect(entries[0]?.endsWith(".lock")).toBe(true)
  expect(other.signal.aborted).toBe(false)
  await other.dispose()
  await expect(readdir(approvalControlDir(root))).rejects.toThrow("ENOENT")
})

test("an unverifiable stop marker fails toward stopping the approval", async () => {
  const control = await startApprovalControl(root, new AbortController().signal, POLLING)
  const [{ token }] = await liveApprovals(root)
  // A self-referencing symlink makes stat fail with ELOOP rather than ENOENT.
  const marker = approvalStopPath(root, token)
  await symlink(marker, marker)
  expect(await aborted(control.signal)).toBe(true)
  const reason = (control.signal.reason as Error).message
  expect(reason.startsWith(APPROVAL_STOP_REASON)).toBe(true)
  expect(reason).toContain("ELOOP")
  await control.dispose()
  expect(await liveApprovals(root)).toEqual([])
})

test("a stop request reports an unverifiable lock's real cause instead of a finished approval", async () => {
  const directory = approvalControlDir(root)
  await mkdir(directory, { recursive: true })
  const lock = join(directory, "looping.lock")
  await symlink(lock, lock)
  await expect(requestApprovalStop(root, "looping")).rejects.toThrow("ELOOP")
  // The marker stays so the owner, if it exists, still observes the stop.
  expect(await Bun.file(approvalStopPath(root, "looping")).exists()).toBe(true)
})

test("approvals from every checkout of one repository share the kill switch's registry", async () => {
  const main = await realpath(await mkdtemp(join(tmpdir(), "makina-approval-repo-")))
  const linked = `${main}-linked`
  try {
    await gitOk(main, ["init", "-q", "-b", "main"])
    await gitOk(main, [
      "-c",
      "user.email=t@e.invalid",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "chore: root",
    ])
    await gitOk(main, ["worktree", "add", "-q", "-b", "feature", linked])
    const control = await startApprovalControl(linked, new AbortController().signal, POLLING)
    try {
      // The main checkout's kill switch sees and stops the linked checkout's approval.
      const [approval, ...others] = await liveApprovals(main)
      expect(others).toEqual([])
      if (!approval) throw new Error("linked approval is not listed from the main checkout")
      expect(await Bun.file(approvalStopPath(main, approval.token)).exists()).toBe(false)
      await requestApprovalStop(main, approval.token)
      expect(await aborted(control.signal)).toBe(true)
      expect(await liveApprovals(linked)).toEqual([approval])
    } finally {
      await control.dispose()
    }
    expect(await liveApprovals(main)).toEqual([])
  } finally {
    await rm(linked, { recursive: true, force: true })
    await rm(main, { recursive: true, force: true })
  }
})

test("dispose resolves when the lock cannot be removed, logs it and still removes the marker", async () => {
  const failures: string[] = []
  const control = await startApprovalControl(root, new AbortController().signal, {
    ...POLLING,
    onCleanupFailure: (step, error) => failures.push(`${step}: ${String(error)}`),
  })
  const [{ token }] = await liveApprovals(root)
  await requestApprovalStop(root, token)
  // A non-empty directory where the lock file was makes the lock removal fail.
  const lock = join(approvalControlDir(root), `${token}.lock`)
  await rm(lock)
  await mkdir(lock)
  await writeFile(join(lock, "blocker"), "")
  await control.dispose()
  expect(failures).toHaveLength(1)
  expect(failures[0]?.startsWith("remove approval lock: ")).toBe(true)
  expect(await Bun.file(approvalStopPath(root, token)).exists()).toBe(false)
  await rm(lock, { recursive: true })
})

test("the approval directory, lock and stop marker are private to their owner", async () => {
  const control = await startApprovalControl(root, new AbortController().signal, POLLING)
  try {
    const [{ token }] = await liveApprovals(root)
    await requestApprovalStop(root, token)
    const paths = [
      approvalControlDir(root),
      join(approvalControlDir(root), `${token}.lock`),
      approvalStopPath(root, token),
    ]
    const modes = await Promise.all(paths.map(async (path) => (await stat(path)).mode))
    expect(modes.map((mode) => mode % GROUP_AND_OTHER_MODULUS)).toEqual([0, 0, 0])
  } finally {
    await control.dispose()
  }
})
