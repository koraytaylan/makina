import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import {
  AUTO_MODE_STOP_REASON,
  liveModes,
  readWatchRecord,
  removeWatchRecord,
  requestModeStop,
  requestWatchStop,
  resumableWatch,
  startAutoModeControl,
  startWatchControl,
  WATCH_STOP_REASON,
  watchIsLive,
  watchRecordPath,
  writeWatchRecord,
} from "../src/modeControl.ts"
import { mapSequentially } from "../src/sequential.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { PERMISSION_BITS, scratchDirectories } from "./execution.ts"
import { rejectionOf } from "./httpServer.ts"
import { pollUntil } from "./timing.ts"

/** Fast marker polling so a requested stop is observed well inside the test window. */
const POLL_INTERVAL_MS = 10
const POLLING = { pollIntervalMs: POLL_INTERVAL_MS }
/** Bounds how long a test waits for a mode's signal to abort. */
const ABORT_WAIT = { attempts: 200, intervalMs: POLL_INTERVAL_MS }
/** Largest Linux pid limit plus one: no process can own it, so its lock is dead. */
const UNUSED_PID = 4_194_305
const OWNER_ONLY_FILE = 0o600
const STARTED_AT = 1_700_000_000_000
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const scratch = scratchDirectories("makina-mode-")
const root = "/checkout/mode-control"
const RECORD = { root, sessionId: "ses_watch", startedAt: STARTED_AT }

beforeEach(async () => {
  assignEnv("XDG_STATE_HOME", await scratch())
})

afterEach(() => {
  restoreEnv()
})

function never(): AbortSignal {
  return new AbortController().signal
}

/** The watch's lock and stop marker, which sit beside its record. */
function watchFile(name: string): string {
  return join(dirname(watchRecordPath(root)), name)
}

async function plantDeadWatch(): Promise<void> {
  await mkdir(dirname(watchRecordPath(root)), { recursive: true })
  await writeFile(watchFile("watch.lock"), JSON.stringify({ pid: UNUSED_PID, at: 1 }))
}

async function refusalOf(work: Promise<unknown>): Promise<string> {
  return ((await rejectionOf(work, "refusal")) as Error).message
}

test("a stop request ends the watch, and its release leaves nothing behind", async () => {
  const watch = await startWatchControl(root, never(), POLLING)
  expect(await watchIsLive(root)).toBe(true)
  expect(await liveModes(root)).toEqual([{ kind: "watch", token: "watch", lockError: undefined }])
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
  expect(await watchIsLive(root)).toBe(true)
  expect(await liveModes(root)).toEqual([
    { kind: "watch", token: "watch", lockError: UNEXPECTED_FAILURE_CAUSE },
  ])
  expect(await refusalOf(startWatchControl(root, never(), POLLING))).toBe(
    "refused: a watch is already running for this repository",
  )
})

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

test("each auto mode is stopped on its own, and the watch is listed before them", async () => {
  const first = await startAutoModeControl(root, never(), POLLING)
  const second = await startAutoModeControl(root, never(), POLLING)
  const watch = await startWatchControl(root, never(), POLLING)
  const modes = await liveModes(root)
  expect(modes.map((mode) => mode.kind)).toEqual(["watch", "auto", "auto"])
  const [, target] = modes
  await requestModeStop(root, target as (typeof modes)[number])
  await pollUntil(() => first.signal.aborted || second.signal.aborted, ABORT_WAIT)
  const reasons = [first, second]
    .filter((mode) => mode.signal.aborted)
    .map((mode) => (mode.signal.reason as Error).message)
  expect(reasons).toEqual([AUTO_MODE_STOP_REASON])
  expect(watch.signal.aborted).toBe(false)
  await requestModeStop(root, modes[0] as (typeof modes)[number])
  await pollUntil(() => watch.signal.aborted, ABORT_WAIT)
  await Promise.all([first.dispose(), second.dispose(), watch.dispose()])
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

test("a damaged watch record is named, never read as a watch that is off", async () => {
  const path = watchRecordPath(root)
  await mkdir(dirname(path), { recursive: true })
  const damaged: [string, string][] = [
    ["{", "it is not JSON"],
    ["[]", "it must hold exactly root, sessionId, startedAt"],
    [JSON.stringify({ ...RECORD, extra: 1 }), "it must hold exactly root, sessionId, startedAt"],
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
