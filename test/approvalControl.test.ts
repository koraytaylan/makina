import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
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
} from "../src/approvalControl.ts"

/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
const WAIT_ATTEMPTS = 200
/** Largest Linux pid limit plus one: no process can own it, so its lock is dead. */
const UNUSED_PID = 4_194_305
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
  const control = await startApprovalControl(root, new AbortController().signal, POLL_INTERVAL_MS)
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
  const control = await startApprovalControl(root, parent.signal, POLL_INTERVAL_MS)
  parent.abort(new Error("plugin unloaded"))
  expect((control.signal.reason as Error).message).toBe("plugin unloaded")
  await control.dispose()
  const early = await startApprovalControl(root, parent.signal, POLL_INTERVAL_MS)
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
  await writeFile(join(directory, "unrelated.stop"), "")
  const live = (await liveApprovals(root)).toSorted((left, right) =>
    left.token.localeCompare(right.token),
  )
  expect(live.map((approval) => approval.token)).toEqual(["corrupt", "ownerless"])
  expect(live[0]?.lockError).toContain("cannot parse")
  expect(live[1]?.lockError).toContain("cannot determine the owner")
  // The dead owner's lock and marker are reaped; unverifiable locks and unrelated files stay.
  expect((await readdir(directory)).toSorted()).toEqual([
    "corrupt.lock",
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
