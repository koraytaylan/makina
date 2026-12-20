/**
 * The work the dashboard lists from the tracker the settings name: its open items beside the intake
 * records of what makina took, a look reused while it is fresh, and a tracker that cannot be read said
 * without losing the records.
 */

import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS, TRACKER_RETRY_MS } from "../src/backoff.ts"
import { loadFactoryConfig } from "../src/config.ts"
import { onTrackerRefresh, WORK_FRESH_MS } from "../src/dashboardTracker.ts"
import { loadDashboardWork, MAX_WORK_ITEMS } from "../src/dashboardWork.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { watchStatusText } from "../src/watchStatus.ts"
import { trackerTarget } from "../src/workSource.ts"
import { captureEnv, withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jiraOptions, TOKEN } from "./sourceJiraFixture.ts"
import {
  JIRA_EMAIL_VARIABLE,
  JIRA_SOURCE,
  JIRA_TOKEN_VARIABLE,
  jiraTable,
  writeSettings,
} from "./watchToolFixture.ts"

const scratch = scratchDirectories("makina-dashboard-work-")
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const VARIABLES = { [JIRA_EMAIL_VARIABLE]: "dev@example.test", [JIRA_TOKEN_VARIABLE]: TOKEN }
const DIGEST_LENGTH = 64
const DIGEST = "0".repeat(DIGEST_LENGTH)
const START = 1_000_000
const TITLE_LENGTH = 300
const LONG_TITLE = "x".repeat(TITLE_LENGTH)

let root = ""

beforeEach(async () => {
  root = await scratch()
  await initTestRepository(root)
})

afterEach(() => {
  setSystemTime()
  restoreEnv()
})

/** The settings of a Jira source reaching `lines`' site. */
function settingsFor(lines: readonly string[]): string[] {
  const source = Object.entries(JIRA_SOURCE).map(
    ([key, value]) => `${key} = ${JSON.stringify(value)}`,
  )
  return [...lines, "", "[source]", ...source]
}

/** A record of the Jira item `key` in `state`. */
function record(
  site: string,
  key: string,
  state: IntakeRecord["state"],
  more: Partial<IntakeRecord> = {},
): IntakeRecord {
  return {
    ...trackerTarget("jira", site, "cloud"),
    key,
    url: `${site}/browse/${key}`,
    title: `Taken ${key}`,
    digest: DIGEST,
    branch: "plans/one",
    state,
    attempts: 1,
    ...more,
  }
}

test("the tracker's items are listed with where makina has them, what wants a person first and closed items last", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: "Waiting" })
    jira.addIssue({ key: "ABC-2", summary: "Planned" })
    jira.addIssue({ key: "ABC-3", summary: "Stuck" })
    await saveIntakeRecord(root, record(jira.url, "ABC-2", "ready", { branch: "plans/two" }))
    await saveIntakeRecord(
      root,
      record(jira.url, "ABC-3", "blocked", { cause: "a\nbad sub-issue" }),
    )
    await saveIntakeRecord(root, record(jira.url, "ABC-9", "done", { plans: ["0001-nine"] }))
    const work = await withEnv(VARIABLES, () => loadDashboardWork(root, { now: START }))
    expect(work).toMatchObject({
      service: "Jira",
      selection: expect.stringContaining("project = ABC"),
      more: 0,
    })
    expect(work?.error).toBeUndefined()
    expect(work?.items.map((item) => [item.key, item.state])).toEqual([
      ["ABC-2", "ready"],
      ["ABC-3", "blocked"],
      ["ABC-1", "available"],
      ["ABC-9", "done"],
    ])
    expect(work?.items[1]?.cause).toBe("a bad sub-issue")
    expect(work?.items[3]).toMatchObject({ title: "Taken ABC-9", plans: ["0001-nine"] })
  })
})

test("a pending close stays visible in the dashboard and watch status, with tracker text for people alone", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    const closeRetry = { at: START, failures: 1, cause: "transition denied" }
    const pending = { plans: ["0001-nine"], closeRetry }
    await saveIntakeRecord(root, record(jira.url, "ABC-9", "approved", pending))
    const work = await withEnv(VARIABLES, () => loadDashboardWork(root, { now: START }))
    expect(work?.items[0]?.cause).toBe("closing failed: transition denied")
    const person = await watchStatusText(root, "session")
    expect(person).toContain('ABC-9 "Taken ABC-9": closing failed: transition denied')
    expect(person).toContain(new Date(START).toISOString())
    const model = await watchStatusText(root, "session", "model")
    expect(model).toContain("ABC-9: closing failed")
    expect(model).not.toContain(closeRetry.cause)
  })
})

test("interactive readers get local state and the previous list while a shared tracker look runs", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: "First" })
    const config = await loadFactoryConfig(root, { apply: false })
    const options = { config, now: START, intakeRecords: [record(jira.url, "ABC-9", "ready")] }
    const refreshes: string[] = []
    const stop = onTrackerRefresh((changed) => {
      refreshes.push(changed)
    })
    try {
      await withEnv(VARIABLES, async () => {
        const initial = await loadDashboardWork(root, { ...options, background: true })
        expect(initial?.refresh).toBe("Refreshing Jira.")
        expect(initial?.items.map((item) => item.key)).toEqual(["ABC-9"])
        expect(refreshes).toEqual([])
        expect(await loadDashboardWork(root, { ...options, background: true })).toEqual(initial)
        const settled = await loadDashboardWork(root, options)
        expect(settled?.refresh).toBeUndefined()
        expect(settled?.items.map((item) => item.key)).toEqual(["ABC-9", "ABC-1"])
      })
    } finally {
      stop()
    }
    expect(refreshes).toEqual([root])
    const later = {
      config,
      now: START + WORK_FRESH_MS,
      intakeRecords: [record(jira.url, "ABC-1", "ready")],
    }
    const pending = await loadDashboardWork(root, { ...later, background: true })
    expect(pending?.refresh).toBe("Refreshing Jira.")
    expect(pending?.items[0]).toMatchObject({ title: "First", state: "ready" })
    const failed = await loadDashboardWork(root, later)
    expect(failed?.error).toContain(JIRA_TOKEN_VARIABLE)
    expect(failed?.items[0]).toMatchObject({ title: "Taken ABC-1", state: "ready" })
    expect(refreshes).toEqual([root])
  })
})

test("a look at the tracker is reused while it is fresh and made again after, and a failed one backs off without shrinking a patient reader's window", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: "First" })
    const look = (now: number) => withEnv(VARIABLES, () => loadDashboardWork(root, { now }))
    await look(START)
    const asked = jira.calls().length
    expect(asked).toBeGreaterThan(0)
    await look(START + WORK_FRESH_MS - 1)
    expect(jira.calls()).toHaveLength(asked)
    jira.addIssue({ key: "ABC-2", summary: "Second" })
    const later = await look(START + WORK_FRESH_MS)
    expect(later?.items.map((item) => item.key)).toEqual(["ABC-1", "ABC-2"])
    expect(jira.calls().length).toBeGreaterThan(asked)
  })
  // A tracker that cannot be reached backs off exponentially and respects a patient caller's window.
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const other = await scratch()
    await initTestRepository(other)
    await writeSettings(other, ...settingsFor(jiraTable(jira)))
    const patient = WORK_FRESH_MS * 10
    const first = await loadDashboardWork(other, { now: START, freshMs: patient })
    expect(first?.error).toContain(JIRA_TOKEN_VARIABLE)
    const beforePatient = await withEnv(VARIABLES, () =>
      loadDashboardWork(other, { now: START + patient - 1, freshMs: patient }),
    )
    expect(beforePatient?.error).toContain(JIRA_TOKEN_VARIABLE)
    // Second consecutive failure doubles the backoff window.
    const secondFail = await loadDashboardWork(other, {
      now: START + patient,
      freshMs: WORK_FRESH_MS,
    })
    expect(secondFail?.error).toContain(JIRA_TOKEN_VARIABLE)
    const thirdWait = Math.min(TRACKER_RETRY_MS * 2, MAX_TRACKER_RETRY_MS)
    const stillHeld = await withEnv(VARIABLES, () =>
      loadDashboardWork(other, { now: START + patient + thirdWait - 1, freshMs: WORK_FRESH_MS }),
    )
    expect(stillHeld?.error).toContain(JIRA_TOKEN_VARIABLE)
    const again = await withEnv(VARIABLES, () =>
      loadDashboardWork(other, { now: START + patient + thirdWait, freshMs: WORK_FRESH_MS }),
    )
    expect(again?.error).toBeUndefined()
  })
})

test("a reader that takes an older look is not served a new one until its own time is up, and takes a newer look another reader made", async () => {
  const patient = WORK_FRESH_MS * 10
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: "First" })
    const look = (now: number, freshMs?: number) =>
      withEnv(VARIABLES, () =>
        loadDashboardWork(root, { now, ...(freshMs !== undefined && { freshMs }) }),
      )
    await look(START, patient)
    const asked = jira.calls().length
    jira.addIssue({ key: "ABC-2", summary: "Second" })
    const kept = await look(START + patient - 1, patient)
    expect(kept?.items.map((item) => item.key)).toEqual(["ABC-1"])
    expect(jira.calls()).toHaveLength(asked)
    // Another reader's own, shorter time makes a new look, which the patient reader then takes too.
    await look(START + patient - 1)
    const shared = await look(START + patient, patient)
    expect(shared?.items.map((item) => item.key)).toEqual(["ABC-1", "ABC-2"])
    const afterShared = jira.calls().length
    expect(afterShared).toBeGreaterThan(asked)
    const again = await look(START + patient * 2 - 1, patient)
    expect(again?.items.map((item) => item.key)).toEqual(["ABC-1", "ABC-2"])
    expect(jira.calls().length).toBeGreaterThan(afterShared)
  })
})

test("a tracker that cannot be read says so and the items makina took are still listed, never a token", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    await saveIntakeRecord(root, record(jira.url, "ABC-4", "planning"))
    const wrong = await withEnv({ ...VARIABLES, [JIRA_TOKEN_VARIABLE]: "wrong-test-token" }, () =>
      loadDashboardWork(root, { now: START }),
    )
    expect(wrong?.error).toContain("401")
    expect(JSON.stringify(wrong)).not.toContain("wrong-test-token")
    expect(wrong?.items.map((item) => [item.key, item.state])).toEqual([["ABC-4", "planning"]])
  })
})

test("settings that name no tracker have no work to list, and settings that do not parse are said", async () => {
  await writeSettings(root, 'base_branch = "main"')
  expect(await loadDashboardWork(root, { now: START })).toBeUndefined()
  await writeSettings(root, "[source]", 'kind = "nowhere"')
  const broken = await loadDashboardWork(root, { now: START })
  expect(broken).toMatchObject({ service: "Work source", items: [], more: 0 })
  expect(broken?.error).toContain("source.kind")
})

test("titles are cut to one printable line and a long list is capped and counted", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: `${LONG_TITLE}\nsecond line` })
    const closed = MAX_WORK_ITEMS + 2
    const leftOut = closed + 1 - MAX_WORK_ITEMS
    await Promise.all(
      Array.from({ length: closed }, (_item, index) =>
        saveIntakeRecord(root, record(jira.url, `OLD-${index}`, "done", { plans: ["0001-old"] })),
      ),
    )
    const work = await withEnv(VARIABLES, () => loadDashboardWork(root, { now: START }))
    expect(work?.items).toHaveLength(MAX_WORK_ITEMS)
    expect(work?.more).toBe(leftOut)
    const first = work?.items.find((item) => item.key === "ABC-1")
    expect(first?.title).not.toContain("\n")
    expect(first?.title.length).toBeLessThan(LONG_TITLE.length)
  })
})

test("preloaded config and intakeRecords skip duplicate reads", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await writeSettings(root, ...settingsFor(jiraTable(jira)))
    jira.addIssue({ key: "ABC-1", summary: "Preloaded work" })
    const configModule = await import("../src/config.ts")
    const intakeModule = await import("../src/intakeRecord.ts")
    const preloadedConfig = await loadFactoryConfig(root, { apply: false })
    const preloadedIntake = [record(jira.url, "ABC-1", "planning")]
    const loadConfigSpy = spyOn(configModule, "loadFactoryConfig")
    const listIntakeSpy = spyOn(intakeModule, "readDashboardIntake")
    try {
      const work = await withEnv(VARIABLES, () =>
        loadDashboardWork(root, {
          now: START,
          config: preloadedConfig,
          intakeRecords: preloadedIntake,
        }),
      )
      expect(loadConfigSpy).not.toHaveBeenCalled()
      expect(listIntakeSpy).not.toHaveBeenCalled()
      expect(work?.items.map((item) => [item.key, item.state])).toEqual([["ABC-1", "planning"]])
    } finally {
      loadConfigSpy.mockRestore()
      listIntakeSpy.mockRestore()
    }
  })
})
