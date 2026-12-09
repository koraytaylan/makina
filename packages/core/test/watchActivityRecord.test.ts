/** What the watch does, kept beside its record: bounded, private, tied to its watch, and read back fail closed. */
import { expect, test } from "bun:test"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { PERMISSION_MODULUS, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { watchRecordPath } from "../src/modeControl.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import {
  MAX_WATCH_ACTIVITY_BYTES,
  MAX_WATCH_STEP_CHARACTERS,
  onWatchActivityChange,
  readWatchActivity,
  removeWatchActivity,
  saveWatchActivity,
  watchActivityIssue,
} from "../src/watchActivityRecord.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { CARD_START, EVENT_GAP_MS } from "./workCardFixture.ts"

registerPlanningBranchFixtures()

const STATE = { startedAt: CARD_START, now: "looking at the request of 0001-add" }

/** Where the activity file of `root`'s repository is: beside the watch record. */
async function activityFile(root: string): Promise<string> {
  return join(dirname(watchRecordPath(await repositoryIdentity(root))), "activity.json")
}

async function plant(root: string, text: string): Promise<void> {
  const path = await activityFile(root)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

test("what the watch does is kept beside its record in a private file and read back for its watch", async () => {
  const root = await fixture()
  await saveWatchActivity(root, {
    ...STATE,
    last: "ran 0001-add",
    nextLookAt: CARD_START + EVENT_GAP_MS,
  })
  const path = await activityFile(root)
  expect((await stat(path)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  const record = await readWatchActivity(root, CARD_START)
  expect(record).toMatchObject({
    startedAt: CARD_START,
    now: STATE.now,
    last: "ran 0001-add",
    nextLookAt: CARD_START + EVENT_GAP_MS,
  })
  expect(record?.updatedAt).toBeGreaterThan(0)
  expect(await readdir(dirname(path))).toEqual(["activity.json"])
})

test("a later save replaces an earlier one, and a step without a last or a next look keeps neither", async () => {
  const root = await fixture()
  await Promise.all([
    saveWatchActivity(root, { ...STATE, last: "first", nextLookAt: CARD_START }),
    saveWatchActivity(root, { ...STATE, now: "second" }),
  ])
  const record = await readWatchActivity(root, CARD_START)
  expect(record?.now).toBe("second")
  expect(record).not.toHaveProperty("last")
  expect(record).not.toHaveProperty("nextLookAt")
})

test("a step is cut to one bounded printable line, and an empty one says the watch is working", async () => {
  const root = await fixture()
  await saveWatchActivity(root, {
    ...STATE,
    now: `${"n".repeat(MAX_WATCH_STEP_CHARACTERS)}\nmore`,
    last: "a\nb",
  })
  const record = await readWatchActivity(root, CARD_START)
  expect(record?.now.length).toBeLessThanOrEqual(MAX_WATCH_STEP_CHARACTERS)
  expect(record?.now).not.toContain("\n")
  expect(record?.last).toBe("a b")
  await saveWatchActivity(root, { ...STATE, now: "" })
  expect((await readWatchActivity(root, CARD_START))?.now).toBe("working")
})

test("a record of another watch, or none at all, reads as nothing", async () => {
  const root = await fixture()
  expect(await readWatchActivity(root, CARD_START)).toBeUndefined()
  await saveWatchActivity(root, STATE)
  expect(await readWatchActivity(root, CARD_START + 1)).toBeUndefined()
  expect(await readWatchActivity(root, undefined)).toMatchObject({ now: STATE.now })
})

test("a record that is not JSON or unsound reads as nothing, and an oversized one is a read failure naming its size", async () => {
  const root = await fixture()
  await plant(root, "{")
  expect(await readWatchActivity(root, CARD_START)).toBeUndefined()
  await plant(root, " ".repeat(MAX_WATCH_ACTIVITY_BYTES + 1))
  const failure = await readWatchActivity(root, CARD_START).catch((error: Error) => error)
  expect((failure as Error).message).toContain(`exceeds ${MAX_WATCH_ACTIVITY_BYTES} bytes`)
  await plant(root, JSON.stringify({ ...STATE, updatedAt: 1, now: "two\nlines" }))
  expect(await readWatchActivity(root, CARD_START)).toBeUndefined()
})

test("the validator names why a record is not one", () => {
  const sound = { ...STATE, updatedAt: 1 }
  expect(watchActivityIssue(sound)).toBeUndefined()
  expect(watchActivityIssue([])).toBe("it is not an object")
  expect(watchActivityIssue({ ...sound, extra: 1 })).toBe('it has the unknown key "extra"')
  expect(watchActivityIssue({ ...sound, startedAt: "x" })).toBe(
    "startedAt and updatedAt must be whole numbers of at least 0",
  )
  expect(watchActivityIssue({ ...sound, updatedAt: -1 })).toBe(
    "startedAt and updatedAt must be whole numbers of at least 0",
  )
  expect(watchActivityIssue({ ...sound, now: "" })).toBe("now must be one printable line")
  expect(watchActivityIssue({ ...sound, last: "a\nb" })).toBe("last must be one printable line")
  expect(watchActivityIssue({ ...sound, nextLookAt: 1.5 })).toBe(
    "nextLookAt must be a whole number of at least 0",
  )
})

test("a removed record is gone, and removing one that is gone is no failure", async () => {
  const root = await fixture()
  await removeWatchActivity(root)
  await saveWatchActivity(root, STATE)
  await removeWatchActivity(root)
  expect(await readWatchActivity(root, undefined)).toBeUndefined()
})

test("a listener is told the checkout root after a save and after a removal, a throwing one is swallowed, and a stopped one is not told", async () => {
  const root = await fixture()
  const told: string[] = []
  const stop = onWatchActivityChange((at) => told.push(`first ${at}`))
  const stopThrowing = onWatchActivityChange(() => {
    throw new Error("a listener that breaks")
  })
  await saveWatchActivity(root, STATE)
  await removeWatchActivity(root)
  expect(told).toEqual([`first ${root}`, `first ${root}`])
  stop()
  stopThrowing()
  await saveWatchActivity(root, STATE)
  expect(told).toHaveLength(2)
})
