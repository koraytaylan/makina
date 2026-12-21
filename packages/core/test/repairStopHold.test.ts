/** The hold of a repair a person started: a lock a stop reaches, a watch of the stop marker, and what it leaves behind. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { repairLockPath, slugDir, stopRequestPath } from "../src/checkpoint.ts"
import {
  acquireAdmissionLock,
  acquireLock,
  acquireRepairLock,
  acquireSelfRepairLock,
  LockHeldError,
  repairIsLive,
  runIsStoppable,
  runLockActivity,
} from "../src/checkpointLock.ts"
import {
  liftAutomaticRepairStop,
  readStopMarker,
  requestStop,
  stopRequestReason,
} from "../src/checkpointStop.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { observeRunState } from "../src/dashboardRun.ts"
import { holdRepairPlans } from "../src/repairStopHold.ts"
import { liveFactoryPlans } from "../src/stopTargets.ts"
import { NONEXISTENT_PID, plantStaleOwnerlessLock } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("makina-repair-hold-")

const SLUG = "0001-a"
const OTHER = "0002-b"
const NO_ACTIVE_RUN = `no active Makina run for ${SLUG}`
const POLLS = { attempts: 40, intervalMs: 50 }
/** How many poll intervals a test waits to see that nothing more happens. */
const QUIET_POLLS = 4

/** A hold over `slugs` and the reasons its watch reported. */
async function held(root: string, ...slugs: string[]) {
  const stops: string[] = []
  const hold = await holdRepairPlans(root, slugs, (reason) => stops.push(reason))
  return { hold, stops }
}

async function markerText(root: string, slug = SLUG): Promise<string | undefined> {
  return await readStopMarker(root, slug)
}

test("a plan whose only live work is a repair a person started takes a stop, and takes none once it ended", async () => {
  const root = await scratch()
  await expect(requestStop(root, SLUG, "dashboard")).rejects.toThrow(NO_ACTIVE_RUN)
  const { hold } = await held(root, SLUG)
  expect(await runIsStoppable(root, SLUG)).toBe(true)
  await requestStop(root, SLUG, "dashboard")
  expect(await stopRequestReason(root, SLUG)).toBe("stop requested from the dashboard")
  await hold.release()
  expect(await runIsStoppable(root, SLUG)).toBe(false)
  expect(await markerText(root)).toBeUndefined()
  await expect(requestStop(root, SLUG, "dashboard")).rejects.toThrow(NO_ACTIVE_RUN)
})

test("a stop of the plan reaches the watch with its reason, once, and release consumes the marker", async () => {
  const root = await scratch()
  const { hold, stops } = await held(root, SLUG, OTHER)
  await requestStop(root, OTHER, "chat")
  expect(await pollUntil(() => stops.length > 0, POLLS)).toBe(true)
  expect(stops).toEqual(["stop requested from /makina-stop-plan"])
  await Bun.sleep(POLLS.intervalMs * QUIET_POLLS)
  expect(stops).toHaveLength(1)
  await hold.release()
  await hold.release()
  expect(await markerText(root, OTHER)).toBeUndefined()
  expect(await runIsStoppable(root, OTHER)).toBe(false)
  expect(await repairIsLive(root, SLUG)).toBe(false)
})

test("a stop marker an earlier run left is no stop of the repair, and a stop over it gives it back on release", async () => {
  const root = await scratch()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  const earlier = `${JSON.stringify({ source: "dashboard", requestedAt: 1 })}\n`
  await writeFile(stopRequestPath(root, SLUG), earlier)
  const { hold, stops } = await held(root, SLUG)
  await Bun.sleep(POLLS.intervalMs * QUIET_POLLS)
  expect(stops).toEqual([])
  await requestStop(root, SLUG, "kill-switch")
  expect(await pollUntil(() => stops.length > 0, POLLS)).toBe(true)
  expect(stops).toEqual(["stop requested from the /makina-stop kill switch"])
  await hold.release()
  expect(await markerText(root)).toBe(earlier)
})

test("an automatic repair's marker the repair's acceptance lifted stays gone on release", async () => {
  const root = await scratch()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(
    stopRequestPath(root, SLUG),
    `${JSON.stringify({ source: "automatic-repair", requestedAt: 1 })}\n`,
  )
  const { hold } = await held(root, SLUG)
  expect(await liftAutomaticRepairStop(root, SLUG)).toBe(true)
  await hold.release()
  expect(await markerText(root)).toBeUndefined()
})

test("release leaves the marker alone while a run is live, since it targets that run", async () => {
  const root = await scratch()
  const { hold } = await held(root, SLUG)
  await requestStop(root, SLUG, "dashboard")
  const releaseRun = await acquireLock(root, SLUG)
  try {
    await hold.release()
    expect(await markerText(root)).toContain('"dashboard"')
  } finally {
    await releaseRun()
  }
})

test("a plan another repair holds refuses the hold, naming the plan, and no lock of it remains", async () => {
  const root = await scratch()
  const first = await held(root, OTHER)
  const attempt = holdRepairPlans(root, [SLUG, OTHER], () => undefined)
  await expect(attempt).rejects.toThrow(`a repair appears active for plan '${OTHER}'`)
  await expect(attempt).rejects.toBeInstanceOf(LockHeldError)
  expect(await repairIsLive(root, SLUG)).toBe(false)
  expect(await repairIsLive(root, OTHER)).toBe(true)
  await first.hold.release()
})

test.each([
  ["a live run", acquireLock, "a makina run appears active"],
  ["an admission", acquireAdmissionLock, "a start of plan '0001-a' is already being admitted"],
  ["an automatic repair", acquireSelfRepairLock, "an automatic repair appears active"],
])("%s refuses the repair's lock", async (_name, acquire, message) => {
  const root = await scratch()
  const release = await acquire(root, SLUG)
  try {
    await expect(acquireRepairLock(root, SLUG)).rejects.toThrow(message)
    expect(await repairIsLive(root, SLUG)).toBe(false)
  } finally {
    await release()
  }
})

test("a live manual repair excludes admissions and automatic repairs without consuming its stop", async () => {
  const root = await scratch()
  const { hold, stops } = await held(root, SLUG)
  try {
    expect(await runLockActivity(root, SLUG)).toBe("repairing")
    await requestStop(root, SLUG, "chat")
    const marker = await markerText(root)
    const message = `a repair appears active for plan '${SLUG}'`
    await expect(acquireAdmissionLock(root, SLUG)).rejects.toThrow(message)
    await expect(acquireAdmissionLock(root, SLUG, { allowSelfRepair: true })).rejects.toThrow(
      message,
    )
    await expect(acquireSelfRepairLock(root, SLUG)).rejects.toThrow(message)
    expect(await markerText(root)).toBe(marker)
    expect(await pollUntil(() => stops.length > 0, POLLS)).toBe(true)
    expect(stops).toEqual(["stop requested from /makina-stop-plan"])
  } finally {
    await hold.release()
  }
  expect(await runLockActivity(root, SLUG)).toBeUndefined()
  const release = await acquireAdmissionLock(root, SLUG)
  await release()
})

test("a repair lock of a crashed process reads as dead and takes no stop", async () => {
  const root = await scratch()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(
    repairLockPath(root, SLUG),
    JSON.stringify({ pid: NONEXISTENT_PID, at: Date.now(), token: "crashed" }),
  )
  expect(await repairIsLive(root, SLUG)).toBe(false)
  await expect(requestStop(root, SLUG, "dashboard")).rejects.toThrow(NO_ACTIVE_RUN)
  const { hold } = await held(root, SLUG)
  expect(await repairIsLive(root, SLUG)).toBe(true)
  await hold.release()
})

test("a repair lock whose owner cannot be judged fails toward stopping", async () => {
  const root = await scratch()
  await plantStaleOwnerlessLock(repairLockPath(root, SLUG))
  expect(await runIsStoppable(root, SLUG)).toBe(true)
  await requestStop(root, SLUG, "dashboard")
  expect(await stopRequestReason(root, SLUG)).toBe("stop requested from the dashboard")
  expect((await observeRunState(root, SLUG, undefined)).state).toBe("unverified")
  await expect(acquireAdmissionLock(root, SLUG)).rejects.toThrow("cannot determine owner")
  await expect(acquireSelfRepairLock(root, SLUG)).rejects.toThrow("cannot determine owner")
  expect(await stopRequestReason(root, SLUG)).toBe("stop requested from the dashboard")
  await expect(holdRepairPlans(root, [SLUG], () => undefined)).rejects.toThrow(
    "cannot determine owner",
  )
})

test("a stop marker that cannot be read refuses the hold and leaves no lock", async () => {
  const root = await scratch()
  await mkdir(stopRequestPath(root, SLUG), { recursive: true })
  const attempt = holdRepairPlans(root, [SLUG], () => undefined)
  await expect(attempt).rejects.toThrow(`refused: the stop marker of ${SLUG} cannot be read`)
  expect(await Bun.file(repairLockPath(root, SLUG)).exists()).toBe(false)
})

test("a marker that becomes unreadable while held is a stop with no named route, and release reports it cannot consume it", async () => {
  const root = await scratch()
  const { hold, stops } = await held(root, SLUG)
  await mkdir(stopRequestPath(root, SLUG), { recursive: true })
  expect(
    await within(
      pollUntil(() => stops.length > 0, POLLS),
      "the unreadable marker",
    ),
  ).toBe(true)
  expect(stops).toEqual(["stop requested from an unidentified source"])
  await expect(hold.release()).rejects.toThrow("repair stop hold cleanup failed")
  expect(await repairIsLive(root, SLUG)).toBe(false)
})

test("a hold over no plan watches nothing and releases at once", async () => {
  const root = await scratch()
  const { hold } = await held(root)
  await hold.release()
  expect(await runIsStoppable(root, SLUG)).toBe(false)
})

test("the kill switch lists a plan a repair holds, and one whose repair lock cannot be judged, but not one that ended", async () => {
  const root = await scratch()
  const { hold } = await held(root, SLUG)
  await plantStaleOwnerlessLock(repairLockPath(root, OTHER))
  const { plans } = await liveFactoryPlans(root)
  expect(plans.map((plan) => plan.slug).sort(compareCodeUnits)).toEqual([SLUG, OTHER])
  expect(plans.find((plan) => plan.slug === SLUG)?.lockError).toBeUndefined()
  expect(plans.find((plan) => plan.slug === OTHER)?.lockError).toBeString()
  await hold.release()
  expect((await liveFactoryPlans(root)).plans.map((plan) => plan.slug)).toEqual([OTHER])
})
