/** The guard of the watch's lock: looks made at once, a look that waited for it, and a guard that stays held or was left behind. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import process from "node:process"
import { requestControlStop } from "../src/backgroundControl.ts"
import { underLockGuard } from "../src/checkpointLock.ts"
import {
  liveModes,
  type ModeTarget,
  readWatchRecord,
  resumableWatch,
  resumeWatchControl,
  startWatchControl,
  WATCH,
  watchRecordPath,
  writeWatchRecord,
} from "../src/modeControl.ts"
import { mapSequentially } from "../src/sequential.ts"
import { watchView } from "../src/watchView.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { GUARD_TEST_TIMEOUT_MS, heldGuardText, ownerName, plantGuard } from "./lockGuardFixture.ts"
import {
  atWorkOnLockText,
  LIVE_WATCH,
  MODE_ROOT,
  never,
  POLLING,
  plantDeadWatch,
  RECORD,
  refusalOf,
  UNUSED_PID,
  watchFile,
  watchGuard,
} from "./modeControlFixtures.ts"

/** Rounds of looks made at once at one dead lock, and the looks in each. */
const LOOK_RACE_ROUNDS = 40
const LOOK_RACE_WIDTH = 6
/** Rounds in which a watch is registered while a look waits for its lock's guard. */
const WAITING_LOOK_ROUNDS = 20
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const scratch = scratchDirectories("makina-mode-guard-")
const root = MODE_ROOT

beforeEach(async () => {
  assignEnv("XDG_STATE_HOME", await scratch())
})

afterEach(() => {
  restoreEnv()
})

/** What a look at the watch's lock, or its registration, says while this process keeps its guard held. */
function heldWatchGuard(): string {
  return heldGuardText(atWorkOnLockText(watchFile("watch.lock")), watchGuard(), process.pid)
}

const stopObservers: [string, () => Promise<unknown>, unknown][] = [
  ["the dashboard", () => watchView(root), { kind: "off" }],
  ["the mode listing", () => liveModes(root), []],
  [
    "concurrent observers",
    () => Promise.all([liveModes(root), watchView(root), resumableWatch(root)]),
    [[], { kind: "off" }, undefined],
  ],
]

test.each(stopObservers)(
  "a dead watch stays stopped after a check by %s",
  async (_name, observe, expected) => {
    await writeWatchRecord(root, RECORD)
    expect(await resumableWatch(root)).toEqual(RECORD)
    await plantDeadWatch()
    await writeFile(watchFile("watch.stop"), "1\n")
    expect(await observe()).toEqual(expected)
    const control = await resumeWatchControl(RECORD, never(), POLLING)
    try {
      expect(control).toBeUndefined()
      expect(await resumableWatch(root)).toBeUndefined()
      expect(await readWatchRecord(root)).toBeUndefined()
      await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
    } finally {
      await control?.dispose()
    }
  },
)

test("reaping keeps the stop and lock when it cannot remove the dead watch's record", async () => {
  await plantDeadWatch()
  await mkdir(watchRecordPath(root))
  await writeFile(watchFile("watch.stop"), "1\n")
  const [listed] = await liveModes(root)
  expect(listed?.lockError).toBe("an unexpected error occurred")
  expect(await readFile(watchFile("watch.stop"), "utf8")).toBe("1\n")
  expect((await readdir(dirname(watchRecordPath(root)))).toSorted()).toEqual([
    "on.json",
    "watch.lock",
    "watch.stop",
  ])
})

test("a stop whose first look finds the dead watch still turns it off if a listing reaps it during the request", async () => {
  await writeWatchRecord(root, RECORD)
  await plantDeadWatch()
  await requestControlStop(WATCH, root, "watch", async (step) => {
    if (step === "looked") {
      await liveModes(root)
    }
  })
  expect(await resumableWatch(root)).toBeUndefined()
  expect(await watchView(root)).toEqual({ kind: "off" })
  await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
})

test("disposal releases the watch lock and keeps the stop if removing its record fails", async () => {
  const failures: string[] = []
  const control = await startWatchControl(root, never(), {
    ...POLLING,
    onCleanupFailure: (step) => failures.push(step),
  })
  await mkdir(watchRecordPath(root))
  await writeFile(watchFile("watch.stop"), "1\n")
  await control.dispose()
  expect(failures).toEqual(["remove the stopped watch's record"])
  expect((await readdir(dirname(watchRecordPath(root)))).toSorted()).toEqual([
    "on.json",
    "watch.stop",
  ])
})

test("a stop marker left after startup reads the record still turns the watch off", async () => {
  await writeWatchRecord(root, RECORD)
  expect(await resumableWatch(root)).toEqual(RECORD)
  await plantDeadWatch()
  await writeFile(watchFile("watch.stop"), "1\n")
  expect(await resumeWatchControl(RECORD, never(), POLLING)).toBeUndefined()
  expect(await readWatchRecord(root)).toBeUndefined()
  await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
})

test(
  "looks racing over a dead watch's lock agree: every load resumes the watch, and no look lists it",
  async () => {
    await writeWatchRecord(root, RECORD)
    const rounds = await mapSequentially(Array.from({ length: LOOK_RACE_ROUNDS }), async () => {
      await plantDeadWatch()
      const resumed = await Promise.all(
        Array.from({ length: LOOK_RACE_WIDTH }, () => resumableWatch(root)),
      )
      await plantDeadWatch()
      const listed = await Promise.all(
        Array.from({ length: LOOK_RACE_WIDTH }, () => liveModes(root)),
      )
      return { resumed, listed }
    })
    const agreed = {
      resumed: Array.from({ length: LOOK_RACE_WIDTH }, () => RECORD),
      listed: Array.from({ length: LOOK_RACE_WIDTH }, () => []),
    }
    expect(rounds).toEqual(rounds.map(() => agreed))
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a look that waited for the guard of a dead watch's lock lists the watch registered meanwhile as live",
  async () => {
    const listings = await mapSequentially(
      Array.from({ length: WAITING_LOOK_ROUNDS }),
      async () => {
        await plantDeadWatch()
        let look: Promise<ModeTarget[]> = Promise.resolve([])
        await underLockGuard(watchGuard(), "the test holds the guard", async () => {
          look = liveModes(root)
          // Two whole looks elsewhere, so the look above has judged the dead lock and waits for the guard.
          await liveModes("/checkout/elsewhere")
          await liveModes("/checkout/elsewhere")
          await writeFile(watchFile("watch.lock"), JSON.stringify({ pid: process.pid, at: 1 }))
        })
        const listed = await look
        await rm(watchFile("watch.lock"))
        return listed
      },
    )
    expect(listings).toEqual(listings.map(() => [LIVE_WATCH]))
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a look at a watch's lock that its registration has created and not yet filled waits for the registration, and lists the watch as live",
  async () => {
    const listings = await mapSequentially(
      Array.from({ length: WAITING_LOOK_ROUNDS }),
      async () => {
        await mkdir(dirname(watchRecordPath(root)), { recursive: true })
        let look: Promise<ModeTarget[]> = Promise.resolve([])
        await underLockGuard(watchGuard(), "the test holds the guard", async () => {
          await writeFile(watchFile("watch.lock"), "")
          look = liveModes(root)
          // Two whole looks elsewhere, so the look above has read the empty lock and waits for the guard.
          await liveModes("/checkout/elsewhere")
          await liveModes("/checkout/elsewhere")
          await writeFile(watchFile("watch.lock"), JSON.stringify({ pid: process.pid, at: 1 }))
        })
        const listed = await look
        await rm(watchFile("watch.lock"))
        return listed
      },
    )
    expect(listings).toEqual(listings.map(() => [LIVE_WATCH]))
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a registration takes the guard of its lock: while a live process keeps it held the start is refused, naming the guard and what frees it, and no lock is made",
  async () => {
    await plantGuard(watchGuard(), process.pid)
    expect(await refusalOf(startWatchControl(root, never(), POLLING))).toBe(
      `refused: a watch may be running for this repository, and its lock cannot be verified: ${heldWatchGuard()}`,
    )
    await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
    expect(await readdir(watchGuard())).toEqual([ownerName(process.pid)])
  },
  GUARD_TEST_TIMEOUT_MS,
)

test(
  "a guard of the watch's lock that a live process keeps held is named, with what frees it, to a listing, a start and a load, and nothing is removed",
  async () => {
    await writeWatchRecord(root, RECORD)
    await plantDeadWatch()
    await plantGuard(watchGuard(), process.pid)
    const unverified = `a watch may be running for this repository, and its lock cannot be verified: ${heldWatchGuard()}`
    const [listed, start, load] = await Promise.all([
      liveModes(root),
      refusalOf(startWatchControl(root, never(), POLLING)),
      refusalOf(resumableWatch(root)),
    ])
    expect(listed).toEqual([{ kind: "watch", token: "watch", lockError: heldWatchGuard() }])
    expect(start).toBe(`refused: ${unverified}`)
    expect(load).toBe(unverified)
    expect((await readdir(dirname(watchRecordPath(root)))).toSorted()).toEqual([
      "on.json",
      "watch.lock",
    ])
    expect(await readdir(watchGuard())).toEqual([ownerName(process.pid)])
  },
  GUARD_TEST_TIMEOUT_MS,
)

test("a guard of the watch's lock left by a process that no longer exists keeps no look and no start out, and nothing of it stays", async () => {
  await plantDeadWatch()
  await plantGuard(watchGuard(), UNUSED_PID)
  expect(await liveModes(root)).toEqual([])
  expect(await readdir(dirname(watchGuard()))).toEqual([])
  await plantDeadWatch()
  await plantGuard(watchGuard(), UNUSED_PID)
  const watch = await startWatchControl(root, never(), POLLING)
  expect(await liveModes(root)).toEqual([LIVE_WATCH])
  await watch.dispose()
  expect(await readdir(dirname(watchGuard()))).toEqual([])
})
