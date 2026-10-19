import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  clearFactoryActivity,
  estimateRemainingMs,
  type FactoryActivity,
  formatDuration,
  formatRemaining,
  readFactoryActivity,
  renderActivity,
  writeFactoryActivity,
} from "../src/progress.ts"

const roots: string[] = []
const SLUG = "0001-progress"
const MILLISECONDS_PER_MINUTE = 60_000
const ONE_SECOND = 1000
const MILLISECONDS_PER_HOUR = 3_600_000
const TEN_MINUTES_MS = 600_000
const EXPECTED_REMAINING_MS = 359_000
const LONG_DURATION_MS = 3_661_000

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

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

test("completed work reports no remaining time", () => {
  expect(estimateRemainingMs(activity({ completed: 70 }))).toBe(0)
  expect(formatDuration(LONG_DURATION_MS)).toBe("1h 1m")
})

test("activity snapshots survive a round trip and clear on demand", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-activity-"))
  roots.push(root)
  const value = activity({ stage: "gates", label: "integration gates", completed: 304, total: 352 })
  await writeFactoryActivity(root, SLUG, value)
  expect(await readFactoryActivity(root, SLUG)).toEqual(value)
  expect(renderActivity(value, value.updatedAt)).toContain("integration gates 304/352")
  await clearFactoryActivity(root, SLUG)
  expect(await readFactoryActivity(root, SLUG)).toBeUndefined()
})
