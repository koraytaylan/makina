/** Partial intake display reads preserve validated records and withhold unverified work. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rmdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import {
  intakeDirectory,
  intakeFileName,
  saveIntakeRecord,
  stepQueue,
} from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { loadNowView, loadNowViewInputs } from "../src/nowViewLoad.ts"
import { sha256Hex } from "../src/sha256.ts"
import { trackerTarget } from "../src/workSource.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { labelsOf, NOW, section } from "./nowViewFixture.ts"
import { EMAIL, jiraOptions, TOKEN } from "./sourceJiraFixture.ts"
import {
  JIRA_EMAIL_VARIABLE,
  JIRA_SOURCE,
  JIRA_TOKEN_VARIABLE,
  jiraTable,
  writeSettings,
} from "./watchToolFixture.ts"

const scratch = scratchDirectories("makina-dashboard-intake-")
const VARIABLES = { [JIRA_EMAIL_VARIABLE]: EMAIL, [JIRA_TOKEN_VARIABLE]: TOKEN }
const SOURCE_LINES = Object.entries(JIRA_SOURCE).map(
  ([key, value]) => `${key} = ${JSON.stringify(value)}`,
)

function record(site: string, key: string, changes: Partial<IntakeRecord> = {}): IntakeRecord {
  return {
    ...trackerTarget("jira", site, "cloud"),
    key,
    title: `Taken ${key}`,
    url: `${site}/browse/${key}`,
    digest: sha256Hex(key),
    branch: "plans/one",
    state: "planning",
    attempts: 1,
    ...changes,
  }
}

test("a damaged intake record leaves independently validated items visible and withholds unverified availability", async () => {
  await withDashboardState(scratch, "partial-work", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
      for (const key of ["ABC-1", "ABC-2", "ABC-3"]) {
        jira.addIssue({ key, summary: key })
      }
      const approved = record(jira.url, "ABC-2", { state: "approved", plans: ["0001-two"] })
      const damaged = record(jira.url, "ABC-1")
      const other = record(jira.url, "ABC-5")
      await saveIntakeRecord(root, approved)
      await saveIntakeRecord(root, damaged)
      await saveIntakeRecord(root, other)
      await saveIntakeRecord(
        root,
        record(jira.url, "ABC-4", { state: "done", plans: ["0002-four"] }),
      )
      const read = () => withEnv(VARIABLES, () => loadDashboardWork(root, { now: NOW }))
      expect((await read())?.items.map((item) => item.state)).toEqual([
        "planning",
        "planning",
        "approved",
        "available",
        "done",
      ])
      const directory = await intakeDirectory(root, damaged)
      const path = join(directory, intakeFileName(damaged.key))
      const second = join(directory, intakeFileName(other.key))
      await writeFile(path, "{")
      await writeFile(second, "{")
      const work = await read()
      expect(work?.error).toContain(`invalid intake record ${path}`)
      expect(work?.error).toContain("1 other intake record could not be read")
      expect(work?.items.map(({ key, state }) => [key, state])).toEqual([
        ["ABC-2", "approved"],
        ["ABC-4", "done"],
      ])
      expect(work?.available).toBeUndefined()
      await expect(stepQueue(root, damaged, undefined)).rejects.toThrow("invalid intake record")
      expect(await readFile(path, "utf8")).toBe("{")
      expect(await readFile(second, "utf8")).toBe("{")
      await saveIntakeRecord(root, damaged)
      await saveIntakeRecord(root, other)
      const recovered = await read()
      expect(recovered?.error).toBeUndefined()
      expect(recovered?.items.map((item) => item.key)).toEqual([
        "ABC-1",
        "ABC-5",
        "ABC-2",
        "ABC-3",
        "ABC-4",
      ])
    })
  })
})

test("a partial intake read keeps valid work and hides unverified work from Up Next, with one scan", async () => {
  await withDashboardState(scratch, "partial-now", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
      const ready = record(jira.url, "ABC-2")
      await saveIntakeRecord(root, ready)
      const path = join(await intakeDirectory(root, ready), intakeFileName("ABC-1"))
      await writeFile(path, "{")
      for (const key of ["ABC-1", "ABC-2", "ABC-3"]) {
        jira.addIssue({ key, summary: "Ready" })
      }
      const fs = await import("node:fs/promises")
      const opens = spyOn(fs, "open")
      try {
        const view = await withEnv(VARIABLES, () => loadNowView(root, { plans: [] }))
        expect(view.failures).toHaveLength(1)
        expect(view.failures[0]).toContain("invalid intake record")
        expect(labelsOf(view, "next")).toEqual([])
        expect(labelsOf(view, "for-watch")).toEqual(["ABC-2 Taken ABC-2"])
        const forWatch = section(view, "for-watch")
        expect(forWatch?.kind === "rows" && forWatch.rows[0]?.actions[0]?.kind).toBe("item")
        expect(opens.mock.calls.filter(([file]) => file === path)).toHaveLength(1)
        expect(await readFile(path, "utf8")).toBe("{")
      } finally {
        opens.mockRestore()
      }
      const withoutWork = await loadNowViewInputs(root, { plans: [], work: undefined })
      expect(withoutWork.intake.map((item) => item.key)).toEqual(["ABC-2"])
      expect(withoutWork.failures[0]).toContain(path)
    })
  })
})

test("an unreadable intake directory withholds availability and names the directory without changing it", async () => {
  await withDashboardState(scratch, "broken-directory", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
      jira.addIssue({ key: "ABC-1", summary: "Ready" })
      const saved = record(jira.url, "ABC-1")
      const directory = await intakeDirectory(root, saved)
      await mkdir(directory, { recursive: true })
      await rmdir(directory)
      await writeFile(directory, "not a directory")
      const work = await withEnv(VARIABLES, () => loadDashboardWork(root))
      expect(work?.error).toContain(directory)
      expect(work?.items).toEqual([])
      expect(await readFile(directory, "utf8")).toBe("not a directory")
    })
  })
})
