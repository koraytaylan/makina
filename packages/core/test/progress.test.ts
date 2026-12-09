import { expect, test } from "bun:test"
import { mkdir, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { slugDir } from "../src/checkpoint.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import {
  clearFactoryActivity,
  estimateRemainingMs,
  type FactoryActivity,
  formatDuration,
  formatRemaining,
  readFactoryActivity,
  writeFactoryActivity,
} from "../src/progress.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const SLUG = "0001-progress"
/** Where the host keeps the activity snapshot, as the TUI reads it. */
const activityPath = (root: string) => join(slugDir(root, SLUG), "activity.json")
const MILLISECONDS_PER_MINUTE = 60_000
const ONE_SECOND = 1000
const MILLISECONDS_PER_HOUR = 3_600_000
const TEN_MINUTES_MS = 600_000
const EXPECTED_REMAINING_MS = 359_000
const LONG_DURATION_MS = 3_661_000
const SUB_MINUTE_MS = 42_400
const MINUTES_DURATION_MS = 125_000
/** Idle time past twice the per-unit pace but inside the five-minute minimum stall grace. */
const IDLE_WITHIN_GRACE_MS = 240_000
const MINIMUM_STALL_GRACE_MS = 300_000
/** Units finished before the overdue poll: one of seventy remains. */
const NEARLY_DONE_UNITS = 69
const ALL_UNITS = 70
/** Six seconds per unit across the sixty-nine finished units. */
const NEARLY_DONE_OBSERVED_MS = 414_000
/** Idle time past the last unit's six-second estimate but inside the stall grace. */
const OVERDUE_IDLE_MS = 30_000

const scratch = scratchDirectories("makina-activity-")

function activity(overrides: Partial<FactoryActivity> = {}): FactoryActivity {
  return {
    stage: "review",
    label: "batch review",
    completed: 10,
    total: 70,
    startedAt: 0,
    updatedAt: 61_000,
    lastProgressAt: MILLISECONDS_PER_MINUTE,
    ...overrides,
  }
}

test("estimates remaining review time from completed units and elapsed work", () => {
  expect(estimateRemainingMs(activity(), MILLISECONDS_PER_MINUTE + ONE_SECOND)).toBe(
    EXPECTED_REMAINING_MS,
  )
  expect(formatRemaining(activity(), MILLISECONDS_PER_MINUTE + ONE_SECOND)).toBe(
    "~5m 59s remaining",
  )
})

test("unknown or unreasonably large estimates render the infinity symbol", () => {
  expect(formatRemaining(activity({ total: 0 }))).toBe("remaining ∞")
  expect(formatRemaining(activity({ completed: 0 }))).toBe("estimating remaining")
  const tooLong = activity({
    completed: 1,
    total: 100,
    startedAt: 0,
    lastProgressAt: MILLISECONDS_PER_HOUR,
  })
  expect(formatRemaining(tooLong, MILLISECONDS_PER_HOUR + ONE_SECOND)).toBe("remaining ∞")
})

test("a stalled stage becomes unbounded instead of counting down forever", () => {
  const stalled = activity({ completed: 10, total: 70, lastProgressAt: 0 })
  expect(formatRemaining(stalled, TEN_MINUTES_MS)).toBe("remaining ∞")
})

test("fast units keep an estimate through the minimum stall grace, then become unbounded", () => {
  // Ten units in one minute: twice the per-unit pace is 12 s, far below the five-minute floor.
  const fast = activity({ completed: 10, total: 1000 })
  expect(estimateRemainingMs(fast, MILLISECONDS_PER_MINUTE + IDLE_WITHIN_GRACE_MS)).toBeDefined()
  expect(
    estimateRemainingMs(fast, MILLISECONDS_PER_MINUTE + MINIMUM_STALL_GRACE_MS + ONE_SECOND),
  ).toBeUndefined()
})

test("overdue pending work renders the infinity symbol instead of a zero estimate", () => {
  const overdue = activity({
    completed: NEARLY_DONE_UNITS,
    total: ALL_UNITS,
    lastProgressAt: NEARLY_DONE_OBSERVED_MS,
  })
  const now = NEARLY_DONE_OBSERVED_MS + OVERDUE_IDLE_MS
  expect(estimateRemainingMs(overdue, now)).toBeUndefined()
  expect(formatRemaining(overdue, now)).toBe("remaining ∞")
})

test("durations render seconds, then minutes and seconds, then hours and minutes", () => {
  expect(formatDuration(SUB_MINUTE_MS)).toBe("42s")
  expect(formatDuration(MINUTES_DURATION_MS)).toBe("2m 5s")
  expect(formatDuration(LONG_DURATION_MS)).toBe("1h 1m")
})

test("completed work reports no remaining time", () => {
  expect(estimateRemainingMs(activity({ completed: 70 }))).toBe(0)
  expect(formatRemaining(activity({ completed: 70 }))).toBe("~0s remaining")
})

test("activity snapshots survive a round trip and clear on demand", async () => {
  const root = await scratch()
  const value = activity({ stage: "gates", label: "integration gates", completed: 304, total: 352 })
  await writeFactoryActivity(root, SLUG, value)
  expect(await readFactoryActivity(root, SLUG)).toEqual(value)
  await clearFactoryActivity(root, SLUG)
  expect(await readFactoryActivity(root, SLUG)).toBeUndefined()
})

/** A fractional count, which no unit of host work can be. */
const FRACTIONAL_COUNT = 1.5
/** A non-string label value. */
const NUMERIC_LABEL = 7
const { lastProgressAt: _omitted, ...withoutLastProgress } = activity()

test.each([
  ["a valid snapshot", JSON.stringify(activity()), activity()],
  [
    "an unknown stage",
    JSON.stringify(activity({ stage: "bogus" as FactoryActivity["stage"] })),
    undefined,
  ],
  [
    "an unknown stage the host never writes",
    JSON.stringify({ ...activity(), stage: "bogus" }),
    undefined,
  ],
  ["a blank label", JSON.stringify(activity({ label: "  " })), undefined],
  ["a non-string label", JSON.stringify({ ...activity(), label: NUMERIC_LABEL }), undefined],
  ["a negative completed count", JSON.stringify(activity({ completed: -1 })), undefined],
  [
    "a fractional completed count",
    JSON.stringify(activity({ completed: FRACTIONAL_COUNT })),
    undefined,
  ],
  ["a negative total", JSON.stringify(activity({ total: -1 })), undefined],
  ["a fractional total", JSON.stringify(activity({ total: FRACTIONAL_COUNT })), undefined],
  ["a non-finite start", JSON.stringify({ ...activity(), startedAt: null }), undefined],
  ["a string update time", JSON.stringify({ ...activity(), updatedAt: "1" }), undefined],
  ["a missing last progress time", JSON.stringify(withoutLastProgress), undefined],
  ["a JSON array", "[]", undefined],
  ["JSON null", "null", undefined],
  ["invalid JSON", "{broken", undefined],
])("reading an activity snapshot with %s", async (_case, raw, expected) => {
  const root = await scratch()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(activityPath(root), raw)
  expect(await readFactoryActivity(root, SLUG)).toEqual(expected)
})

/** One byte more than an activity snapshot may hold. */
const OVERSIZED_ACTIVITY_BYTES = 65_537

test.each([
  ["a directory", (path: string) => mkdir(path)],
  [
    "a symbolic link to a valid snapshot",
    async (path: string) => {
      const target = `${path}.target`
      await writeFile(target, JSON.stringify(activity()))
      await symlink(target, path)
    },
  ],
  [
    "a FIFO",
    (path: string) => {
      Bun.spawnSync(["mkfifo", path])
      return Promise.resolve()
    },
  ],
  ["an oversized file", (path: string) => writeFile(path, " ".repeat(OVERSIZED_ACTIVITY_BYTES))],
])(
  "an activity snapshot that is %s rejects the read promptly instead of reading as absent",
  async (_case, make) => {
    const root = await scratch()
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await make(activityPath(root))
    await expect(within(readFactoryActivity(root, SLUG), "the activity read")).rejects.toThrow(
      activityPath(root),
    )
  },
)

test("writing activity creates a private run directory and activity file", async () => {
  const root = await scratch()
  await writeFactoryActivity(root, SLUG, activity())
  expect((await stat(slugDir(root, SLUG))).mode % PERMISSION_MODULUS).toBe(PRIVATE_DIRECTORY_MODE)
  expect((await stat(activityPath(root))).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
})
