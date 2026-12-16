import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type BackgroundControl, startControl } from "../src/backgroundControl.ts"
import { withJournal } from "../src/journal.ts"
import { MAX_MODE_RECORD_BYTES } from "../src/modeAttempts.ts"
import {
  AUTO_MODE_STOP_REASON,
  liveModeAttempts,
  liveModes,
  readWatchRecord,
  removeWatchRecord,
  requestModeStop,
  requestWatchStop,
  resumableWatch,
  startAutoModeControl,
  startWatchControl,
  WATCH,
  WATCH_STOP_REASON,
  watchIsLive,
  watchRecordPath,
  writeWatchRecord,
} from "../src/modeControl.ts"
import { mapSequentially } from "../src/sequential.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { PERMISSION_BITS, scratchDirectories } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import { GUARD_TEST_TIMEOUT_MS } from "./lockGuardFixture.ts"
import {
  LIVE_WATCH,
  MODE_ROOT,
  never,
  ownerlessLockText,
  POLL_INTERVAL_MS,
  POLLING,
  plantDeadWatch,
  RECORD,
  refusalOf,
  watchFile,
} from "./modeControlFixtures.ts"
import { pollUntil } from "./timing.ts"

/** Bounds how long a test waits for a mode's signal to abort. */
const ABORT_WAIT = { attempts: 200, intervalMs: POLL_INTERVAL_MS }
const OWNER_ONLY_FILE = 0o600
/** Rounds and concurrent starts and looks per round of the reaping race. */
const REAP_RACE_ROUNDS = 40
const REAP_RACE_WIDTH = 6
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const scratch = scratchDirectories("makina-mode-")
const root = MODE_ROOT

beforeEach(async () => {
  assignEnv("XDG_STATE_HOME", await scratch())
})

afterEach(() => {
  restoreEnv()
})

test("a stop request ends the watch, and its release leaves nothing behind", async () => {
  const watch = await startWatchControl(root, never(), POLLING)
  expect(await watchIsLive(root)).toBe(true)
  expect(await liveModes(root)).toEqual([LIVE_WATCH])
  await requestWatchStop(root)
  await pollUntil(() => watch.signal.aborted, ABORT_WAIT)
  expect((watch.signal.reason as Error).message).toBe(WATCH_STOP_REASON)
  await watch.dispose()
  expect(await watchIsLive(root)).toBe(false)
  await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
})

test("a second watch of the repository is refused while the first is registered", async () => {
  const first = await startWatchControl(root, never(), POLLING)
  expect(await refusalOf(startWatchControl(root, never(), POLLING))).toBe(
    "refused: a watch is already running for this repository",
  )
  await first.dispose()
  const second = await startWatchControl(root, never(), POLLING)
  await second.dispose()
})

test("a watch whose process is gone is reaped, and one whose lock cannot be judged is treated as live", async () => {
  await plantDeadWatch()
  const watch = await startWatchControl(root, never(), POLLING)
  await watch.dispose()
  await mkdir(dirname(watchRecordPath(root)), { recursive: true })
  await writeFile(watchFile("watch.lock"), "not json")
  const noOwner = ownerlessLockText(watchFile("watch.lock"))
  expect(await watchIsLive(root)).toBe(true)
  expect(await liveModes(root)).toEqual([{ kind: "watch", token: "watch", lockError: noOwner }])
  expect(await refusalOf(startWatchControl(root, never(), POLLING))).toBe(
    `refused: a watch may be running for this repository, and its lock cannot be verified: ${noOwner}`,
  )
  expect(await readdir(dirname(watchRecordPath(root)))).toEqual(["watch.lock"])
})

test(
  "reapers racing registrations over a dead watch's lock admit exactly one watch, keep its lock and call no lock unverifiable",
  async () => {
    const outcomes = await mapSequentially(Array.from({ length: REAP_RACE_ROUNDS }), async () => {
      await plantDeadWatch()
      const starts = Array.from({ length: REAP_RACE_WIDTH }, () =>
        startWatchControl(root, never(), POLLING),
      )
      const looks = Array.from({ length: REAP_RACE_WIDTH }, () => liveModes(root))
      const settledStarts = await Promise.allSettled(starts)
      const unverified = (await Promise.all(looks)).flat().filter((mode) => mode.lockError)
      const registered: BackgroundControl[] = []
      for (const start of settledStarts) {
        if (start.status === "fulfilled") {
          registered.push(start.value)
        }
      }
      const lockKept = await watchIsLive(root)
      await Promise.all(registered.map((watch) => watch.dispose()))
      return { registered: registered.length, lockKept, unverified }
    })
    expect(outcomes).toEqual(
      outcomes.map(() => ({ registered: 1, lockKept: true, unverified: [] })),
    )
  },
  GUARD_TEST_TIMEOUT_MS,
)

test("a watch that cannot be registered for another reason names that reason", async () => {
  const blocked = join(await scratch(), "state-home-is-a-file")
  await writeFile(blocked, "")
  assignEnv("XDG_STATE_HOME", blocked)
  expect(await refusalOf(startWatchControl(root, never(), POLLING))).toContain("ENOTDIR")
})

test("a stop for a watch that is not running is refused and leaves no marker", async () => {
  expect(await refusalOf(requestWatchStop(root))).toBe("the watch already ended")
  await writeWatchRecord(root, RECORD)
  expect(await refusalOf(requestWatchStop(root))).toBe("the watch already ended")
  expect(await readdir(dirname(watchRecordPath(root)))).toEqual(["on.json"])
})

test("auto mode is exclusive in a repository, and the watch is listed before it", async () => {
  const auto = await startAutoModeControl(root, never(), POLLING)
  await expect(startAutoModeControl(root, never(), POLLING)).rejects.toThrow(
    "refused: auto mode is already running for this repository",
  )
  await expect(startWatchControl(root, never(), POLLING)).rejects.toThrow(
    "refused: auto mode is already running for this repository",
  )
  const watch = await startControl(WATCH, root, never(), {
    ...POLLING,
    label: "the watch",
    token: "watch",
  })
  const modes = await liveModes(root)
  expect(modes.map((mode) => mode.kind)).toEqual(["watch", "auto"])
  const [, target] = modes
  await requestModeStop(root, target as (typeof modes)[number])
  await pollUntil(() => auto.signal.aborted, ABORT_WAIT)
  expect((auto.signal.reason as Error).message).toBe(AUTO_MODE_STOP_REASON)
  expect(watch.signal.aborted).toBe(false)
  await requestModeStop(root, modes[0] as (typeof modes)[number])
  await pollUntil(() => watch.signal.aborted, ABORT_WAIT)
  await Promise.all([auto.dispose(), watch.dispose()])
  expect(await liveModes(root)).toEqual([])
})

test("the parent's abort ends a mode with the parent's reason, not a stop", async () => {
  const parent = new AbortController()
  const watch = await startWatchControl(root, parent.signal, POLLING)
  parent.abort(new Error("plugin unloaded"))
  expect((watch.signal.reason as Error).message).toBe("plugin unloaded")
  await watch.dispose()
})

test("the watch record round-trips, is private, and its removal is idempotent", async () => {
  expect(await readWatchRecord(root)).toBeUndefined()
  await writeWatchRecord(root, RECORD)
  expect(await readWatchRecord(root)).toEqual(RECORD)
  const { mode } = await stat(watchRecordPath(root))
  expect(mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_FILE)
  await removeWatchRecord(root)
  await removeWatchRecord(root)
  expect(await readWatchRecord(root)).toBeUndefined()
  await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
})

test("an oversized attempt list leaves the previous observation and the mode running", async () => {
  const journal = await testJournal()
  const watch = await startWatchControl(root, never())
  try {
    const attempted = new Set(["0001-first"])
    await watch.publishAttempts(attempted)
    const large = new Set([...attempted, `0002-${"x".repeat(MAX_MODE_RECORD_BYTES)}`])
    await withJournal(journal, () => watch.publishAttempts(large))
    expect(await journalOfType(journal.directory, "failure")).toMatchObject([
      {
        where: "watch attempted plans",
        error: { message: expect.stringContaining("exceed their size limit") },
      },
    ])
    expect(await liveModeAttempts("watch", root)).toEqual(attempted)
    expect(watch.signal.aborted).toBe(false)
  } finally {
    await watch.dispose()
  }
})

test("an oversized watch record cannot replace one the next load can read", async () => {
  await writeWatchRecord(root, RECORD)
  await expect(
    writeWatchRecord(root, { ...RECORD, sessionId: "x".repeat(MAX_MODE_RECORD_BYTES) }),
  ).rejects.toThrow("the watch record exceeds its size limit")
  expect(await readWatchRecord(root)).toEqual(RECORD)
})

test("a damaged watch record is named, never read as a watch that is off", async () => {
  const path = watchRecordPath(root)
  await mkdir(dirname(path), { recursive: true })
  const damaged: [string, string][] = [
    ["{", "it is not JSON"],
    ["[]", "it must hold exactly root, sessionId, startedAt"],
    [JSON.stringify({ ...RECORD, extra: 1 }), "it must hold exactly root, sessionId, startedAt"],
    [
      JSON.stringify({ ...RECORD, tracker: "wrong" }),
      "it must hold exactly root, sessionId, startedAt",
    ],
    [
      JSON.stringify({ ...RECORD, item: "7", tracker: "wrong" }),
      "tracker must be a sha256 digest in hex",
    ],
    [JSON.stringify({ ...RECORD, history: [] }), "history must"],
    [JSON.stringify({ ...RECORD, history: { invalid: null } }), "history must"],
    [JSON.stringify({ ...RECORD, history: { "0001-plan": "bad" } }), "history must"],
    [JSON.stringify({ ...RECORD, root: "" }), "root must be a non-empty string"],
    [JSON.stringify({ ...RECORD, sessionId: 7 }), "sessionId must be a non-empty string"],
    [
      JSON.stringify({ ...RECORD, startedAt: -1 }),
      "startedAt must be a whole number of at least 0",
    ],
  ]
  const messages = await mapSequentially(damaged, async ([text]) => {
    await writeFile(path, text)
    return refusalOf(readWatchRecord(root))
  })
  expect(messages.map((message, index) => message.includes(damaged[index]?.[1] ?? "?"))).toEqual(
    damaged.map(() => true),
  )
  expect(messages.every((message) => message.includes(path))).toBe(true)
})

test("a load resumes a watch that is on for its checkout and registered by no live process", async () => {
  expect(await resumableWatch(root)).toBeUndefined()
  await writeWatchRecord(root, RECORD)
  expect(await resumableWatch(root)).toEqual(RECORD)
  expect(await resumableWatch("/checkout/another")).toBeUndefined()
  await plantDeadWatch()
  expect(await resumableWatch(root)).toEqual(RECORD)
  const live = await startWatchControl(root, never(), POLLING)
  expect(await resumableWatch(root)).toBeUndefined()
  await live.dispose()
  expect(await readWatchRecord(root)).toEqual(RECORD)
})

test("a stop its process died before obeying turns the watch off instead of resuming it", async () => {
  await writeWatchRecord(root, RECORD)
  await plantDeadWatch()
  await writeFile(watchFile("watch.stop"), "1\n")
  expect(await resumableWatch(root)).toBeUndefined()
  expect(await readWatchRecord(root)).toBeUndefined()
  await expect(readdir(dirname(watchRecordPath(root)))).rejects.toThrow("ENOENT")
})

const MODE_EXCLUSION_ROUNDS = 10

test(
  "concurrent auto mode and watch starts admit only one mode",
  async () => {
    const counts = await mapSequentially(
      Array.from({ length: MODE_EXCLUSION_ROUNDS }),
      async () => {
        const results = await Promise.allSettled([
          startAutoModeControl(root, never(), POLLING),
          startWatchControl(root, never(), POLLING),
        ])
        const active: BackgroundControl[] = []
        for (const result of results) {
          if (result.status === "fulfilled") {
            active.push(result.value)
          }
        }
        await Promise.all(active.map((control) => control.dispose()))
        return active.length
      },
    )
    expect(counts).toEqual(Array.from({ length: MODE_EXCLUSION_ROUNDS }, () => 1))
  },
  GUARD_TEST_TIMEOUT_MS,
)
