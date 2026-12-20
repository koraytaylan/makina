import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  abortBackgroundRun,
  backgroundRunActive,
  backgroundRunKey,
  backgroundRunOutcome,
  backgroundRunResumeAttempts,
  clearAutoResumeMarker,
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  trackBackgroundRun,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"
import { slugDir } from "../src/checkpoint.ts"
import { XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { blockerFingerprint } from "../src/gateFingerprint.ts"
import { retainRefusedMarker } from "../src/pluginResumeState.ts"
import {
  freshBudget,
  MAX_JUDGED_SELF_REPAIRS,
  MAX_NEW_BLOCKER_REFILLS,
  refillOnProgress,
} from "../src/selfRepair.ts"
import {
  OTHER_OWNER,
  OWNER,
  PRIOR_RELOAD_ATTEMPTS,
  registerBackgroundRunFixtures,
  SLUG,
} from "./backgroundRunFixtures.ts"
import { withEnv } from "./env.ts"

const fixture = registerBackgroundRunFixtures()

test("unloading a repaired run and retaining a refused resume keep its repair history and both budgets", async () => {
  const root = await fixture()
  const repairBudget = freshBudget()
  for (const cause of ["format", "types", "format"]) {
    refillOnProgress(repairBudget, Number.POSITIVE_INFINITY, blockerFingerprint(cause))
  }
  repairBudget.judged = 1
  repairBudget.rejected = true
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("stopped"), {
    owner: OWNER,
    priorAttempts: 1,
    repairBudget,
  })
  abortBackgroundRun(backgroundRunKey(root, SLUG))
  expect(readAutoResumeMarker(root, SLUG)).toMatchObject({ attempts: 2, repairBudget })
  retainRefusedMarker(root, SLUG)
  expect(readAutoResumeMarker(root, SLUG)).toMatchObject({ attempts: 3, repairBudget })
})

test.each([
  { judged: -1 },
  { judged: MAX_JUDGED_SELF_REPAIRS + 1 },
  { remaining: null },
  { rejected: "false" },
  { sameBlockerRuns: 0 },
  { blockers: ["bad fingerprint"] },
  { latestBlocker: blockerFingerprint("missing") },
  { newBlockerRefills: MAX_NEW_BLOCKER_REFILLS + 1 },
])("a corrupt repair budget %j refuses the marker read and stays in place", async (invalid) => {
  const root = await fixture()
  const path = join(slugDir(root, SLUG), "auto-resume.json")
  await mkdir(slugDir(root, SLUG), { recursive: true })
  const marker = JSON.stringify({
    at: 1,
    attempts: 1,
    reason: SELF_REPAIR_REASON,
    repairBudget: { ...freshBudget(), ...invalid },
  })
  await writeFile(path, marker)
  expect(() => readAutoResumeMarker(root, SLUG)).toThrow(
    `invalid automatic repair budget for ${SLUG}`,
  )
  expect(await readFile(path, "utf8")).toBe(marker)
})

test("a marker is renamed into place and a failed write leaves no temporary file", async () => {
  const root = await fixture()
  const marker = { at: 1, attempts: 1, reason: "plugin unloaded" }
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(true)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect((await stat(slugDir(root, SLUG))).mode % PERMISSION_MODULUS).toBe(PRIVATE_DIRECTORY_MODE)
  const markerMode = (await stat(join(slugDir(root, SLUG), "auto-resume.json"))).mode
  expect(markerMode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  expect(readAutoResumeMarker(root, SLUG)).toEqual(marker)
  // A non-empty directory at the marker path makes the final rename fail.
  clearAutoResumeMarker(root, SLUG)
  await mkdir(join(slugDir(root, SLUG), "auto-resume.json", "keep"), { recursive: true })
  await writeFile(join(slugDir(root, SLUG), "auto-resume.json", "keep", "data"), "user data")
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(false)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect(() => readAutoResumeMarker(root, SLUG)).toThrow()
})

test("only an unload whose resume marker was written records attempts for that exact outcome", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  // Every tracked outcome settles before the test ends, so the owners' drains never hang.
  const settlers: Array<(value: string) => void> = []
  const pending = (): Promise<string> => {
    const { promise, resolve } = Promise.withResolvers<string>()
    settlers.push(resolve)
    return promise
  }
  const settled = pending()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), settled, {
    owner: OWNER,
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  expect(backgroundRunResumeAttempts(key, settled)).toBeUndefined()
  abortBackgroundRun(key)
  expect(backgroundRunResumeAttempts(key, settled)).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
  // Another outcome for the same plan never inherits the record.
  expect(backgroundRunResumeAttempts(key, pending())).toBeUndefined()

  // A failed marker write leaves the run aborted but records no pending resume.
  const failing = await fixture()
  const failingKey = backgroundRunKey(failing, SLUG)
  await mkdir(join(slugDir(failing, SLUG), "auto-resume.json", "keep"), { recursive: true })
  const controller = new AbortController()
  const unmarked = pending()
  trackBackgroundRun({ root: failing, slug: SLUG }, controller, unmarked, { owner: OTHER_OWNER })
  abortBackgroundRun(failingKey)
  expect(controller.signal.aborted).toBe(true)
  expect(backgroundRunResumeAttempts(failingKey, unmarked)).toBeUndefined()
  for (const settle of settlers) {
    settle("stopped")
  }
})

test("an unloaded run keeps auto mode on its marker, and only a literal true counts as auto mode", async () => {
  const root = await fixture()
  const ordinary = await fixture()
  const settlers: Array<(value: string) => void> = []
  const track = (where: string, options: { auto?: ReadonlySet<string> }): Promise<string> => {
    const { promise, resolve } = Promise.withResolvers<string>()
    settlers.push(resolve)
    trackBackgroundRun({ root: where, slug: SLUG }, new AbortController(), promise, {
      owner: OWNER,
      ...options,
    })
    return promise
  }
  track(root, { auto: new Set(["0002-prior"]) })
  track(ordinary, {})
  abortBackgroundRun(backgroundRunKey(root, SLUG))
  abortBackgroundRun(backgroundRunKey(ordinary, SLUG))
  expect(readAutoResumeMarker(root, SLUG)).toMatchObject({
    reason: "plugin unloaded",
    auto: new Set(["0002-prior"]),
  })
  expect(readAutoResumeMarker(ordinary, SLUG)).not.toHaveProperty("auto")
  await writeFile(
    join(slugDir(root, SLUG), "auto-resume.json"),
    JSON.stringify({ at: 1, attempts: 1, reason: "plugin unloaded", auto: "yes" }),
  )
  expect(readAutoResumeMarker(root, SLUG)).toEqual({
    at: 1,
    attempts: 1,
    reason: "plugin unloaded",
  })
  for (const settle of settlers) {
    settle("stopped")
  }
})

test("auto mode accepts a legacy marker but never restarts with malformed attempt history", async () => {
  const root = await fixture()
  const marker = { at: 1, attempts: 1, reason: "plugin unloaded", auto: true }
  await mkdir(slugDir(root, SLUG), { recursive: true })
  const path = join(slugDir(root, SLUG), "auto-resume.json")
  await writeFile(path, JSON.stringify(marker))
  expect(readAutoResumeMarker(root, SLUG)?.auto).toEqual(new Set())
  await writeFile(path, JSON.stringify({ ...marker, visited: null }))
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  await writeFile(path, JSON.stringify({ ...marker, visited: ["bogus"] }))
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
})

test("a freshly evaluated module copy shares the registry and sees a predecessor's run", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  // A query suffix makes Bun evaluate a second, independent copy of the module, as a reload may.
  const reloaded = (await import(
    `../src/backgroundRun.ts?reload=${Date.now()}`
  )) as typeof import("../src/backgroundRun.ts")
  const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), outcome, { owner: OWNER })
  expect(reloaded.backgroundRunActive).not.toBe(backgroundRunActive)
  expect(reloaded.backgroundRunActive(key)).toBe(true)
  expect(reloaded.backgroundRunOutcome(key)).toBe(outcome)
  // Another owner's unload through the reloaded copy leaves the run untouched.
  reloaded.abortBackgroundRuns(OTHER_OWNER)
  expect(backgroundRunActive(key)).toBe(true)
  settle("landed")
  await reloaded.drainBackgroundRuns(OWNER)
  expect(backgroundRunActive(key)).toBe(false)
  expect(backgroundRunOutcome(key)).toBeUndefined()
})

test("a resume marker that cannot be written leaves a durable diagnostic", async () => {
  const state = await fixture()
  const root = await fixture()
  const blockedRoot = join(root, "not-a-directory")
  await writeFile(blockedRoot, "")
  await withEnv({ [XDG_STATE_HOME_KEY]: state }, async () => {
    const controller = new AbortController()
    const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
    trackBackgroundRun({ root: blockedRoot, slug: SLUG }, controller, outcome, { owner: OWNER })
    abortBackgroundRun(backgroundRunKey(blockedRoot, SLUG))
    expect(controller.signal.aborted).toBe(true)
    const log = await readFile(join(state, "makina", "diagnostics.log"), "utf8")
    expect(log).toContain(`could not record the automatic resume for ${SLUG}`)
    settle("stopped")
    await outcome
  })
})

test("only a missing or unparsable resume marker reads as absent; another read failure throws", async () => {
  const root = await fixture()
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(join(slugDir(root, SLUG), "auto-resume.json"), "{ not json")
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  await rm(join(slugDir(root, SLUG), "auto-resume.json"))
  await mkdir(join(slugDir(root, SLUG), "auto-resume.json"))
  let thrown: NodeJS.ErrnoException | undefined
  try {
    readAutoResumeMarker(root, SLUG)
  } catch (error) {
    thrown = error as NodeJS.ErrnoException
  }
  expect(thrown?.code).toBe("EISDIR")
})
