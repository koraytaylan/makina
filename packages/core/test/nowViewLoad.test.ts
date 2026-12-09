/** The loader of the Now view over a fixture repository: what it reads on its own, and what it says it could not. */
import { afterEach, expect, test } from "bun:test"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { loadNowView, loadNowViewInputs } from "../src/nowViewLoad.ts"
import { saveWorkCard } from "../src/workCards.ts"
import { useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { captureEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { NOW } from "./nowViewFixture.ts"
import { jiraOptions } from "./sourceJiraFixture.ts"
import { JIRA_SOURCE, jiraTable, writeSettings } from "./watchToolFixture.ts"
import { sampleCard } from "./workCardFixture.ts"

const scratch = scratchDirectories("makina-now-view-")
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const DIGEST_LENGTH = 64
const DIGEST = "0".repeat(DIGEST_LENGTH)

afterEach(() => {
  restoreEnv()
})

test("the repository's plans, drafts and runs become blocks, with nothing left unread", async () => {
  await withDashboardState(scratch, "load", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const view = await loadNowView(root, { now: NOW, work: undefined })
    expect(view.failures).toEqual([])
    expect(view.counts.plans).toBe(2)
    expect(view.counts.items).toBeUndefined()
    const approve = view.blocks.find((block) => block.id === "approve:legacy/0011-new-widget")
    expect(approve?.state).toBe("needs you")
    const run = view.blocks.find((block) => block.subject.plan?.slug === "0001-add-widget")
    expect(run).toBeDefined()
    expect(JSON.parse(JSON.stringify(view))).toEqual(view)
    expect(view.band?.subject).toBeDefined()
  })
})

test("a tracker's item being read and its record come from the state home and the settings", async () => {
  await withDashboardState(scratch, "tracker", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      const source = Object.entries(JIRA_SOURCE).map(
        ([key, value]) => `${key} = ${JSON.stringify(value)}`,
      )
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...source)
      const record: IntakeRecord = {
        source: "jira",
        key: "ABC-1",
        url: "https://example.atlassian.net/browse/ABC-1",
        title: "Taken ABC-1",
        digest: DIGEST,
        state: "planning",
        attempts: 1,
      }
      await saveIntakeRecord(root, record)
      await saveWorkCard(root, sampleCard({ item: "ABC-1", title: "Taken ABC-1" }))
      const inputs = await loadNowViewInputs(root, { now: NOW, work: undefined })
      expect(inputs.intake.map((entry) => entry.key)).toEqual(["ABC-1"])
      expect(inputs.workCards).toHaveLength(1)
      expect(inputs.settings.source).toBe("jira")
      expect(inputs.settings.selection).toContain("project = ABC")
      const view = await loadNowView(root, { now: NOW, work: undefined })
      const [block] = view.blocks
      expect(block?.headline).toBe("Reading")
      expect(block?.subject.item?.sourceLabel).toBe("jira issue")
      expect(view.failures).toEqual([])
    })
  })
})

test("settings that cannot be read are a line of failures, and the plans are still shown", async () => {
  await withDashboardState(scratch, "settings", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    await writeSettings(root, "this is = not [valid")
    const view = await loadNowView(root, { now: NOW, work: undefined })
    expect(view.failures).toHaveLength(1)
    expect(view.failures[0]).toStartWith("the settings cannot be read")
    expect(view.counts.plans).toBe(2)
  })
})

test("plans the host already loaded are not read again", async () => {
  await withDashboardState(scratch, "given", async ({ root }) => {
    const view = await loadNowView(root, { now: NOW, plans: [], work: undefined })
    expect(view.counts.plans).toBe(0)
    expect(view.idle?.headline).toBe("Nothing is running.")
  })
})
