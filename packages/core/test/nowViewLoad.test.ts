/** The loader of the Now view over a fixture repository: what it reads on its own, and what it says it could not. */

import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import { dirname } from "node:path"
import { startApprovalControl } from "../src/approvalControl.ts"
import { compareCodeUnits } from "../src/compare.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  writeFileAtomic,
} from "../src/fsPath.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { attemptsPath } from "../src/modeAttempts.ts"
import { startAutoModeControl, startWatchControl, WATCH } from "../src/modeControl.ts"
import { loadNowView, loadNowViewInputs } from "../src/nowViewLoad.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { saveWorkCard } from "../src/workCards.ts"
import { trackerTarget } from "../src/workSource.ts"
import { useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { captureEnv, withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { LIVE_WATCH, never } from "./modeControlFixtures.ts"
import { labelsOf, NOW, plan, section, stage, task } from "./nowViewFixture.ts"
import { EMAIL, jiraOptions, TOKEN } from "./sourceJiraFixture.ts"
import {
  JIRA_EMAIL_VARIABLE,
  JIRA_SOURCE,
  JIRA_TOKEN_VARIABLE,
  jiraTable,
  writeSettings,
} from "./watchToolFixture.ts"
import { sampleCard } from "./workCardFixture.ts"

const dashboardWorkModule = await import("../src/dashboardWork.ts")
const scratch = scratchDirectories("makina-now-view-")
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const SOURCE_LINES = Object.entries(JIRA_SOURCE).map(
  ([key, value]) => `${key} = ${JSON.stringify(value)}`,
)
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

test("Up next keeps the tracker's order across digit boundaries and custom ordering", async () => {
  await withDashboardState(scratch, "tracker-order", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
      const keys = ["ABC-9", "ABC-10", "ABC-2"]
      for (const key of keys) {
        jira.addIssue({ key, summary: "Ready" })
      }
      const variables = { [JIRA_EMAIL_VARIABLE]: EMAIL, [JIRA_TOKEN_VARIABLE]: TOKEN }
      const view = await withEnv(variables, () => loadNowView(root, { plans: [] }))
      const next = section(view, "next")
      expect(next?.kind === "rows" && next.rows.map((row) => row.item)).toEqual(keys)
    })
  })
})

test("a tracker's item being read and its record come from the state home and the settings", async () => {
  await withDashboardState(scratch, "tracker", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
      const record: IntakeRecord = {
        ...trackerTarget("jira", jira.url, "cloud"),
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

test("the configured plan title filter selects Up Next while other ready plans retain a manual start", async () => {
  await withDashboardState(scratch, "plan-title", async ({ root }) => {
    await writeSettings(root, "[source]", 'kind = "plans"', 'title = "bIlLiNg"')
    const view = await loadNowView(root, {
      now: NOW,
      plans: [plan("0003-billing"), plan("0002-a", { title: "Billing export" }), plan("0001-a")],
      work: undefined,
    })
    expect(view.failures).toEqual([])
    expect(labelsOf(view, "next")).toEqual(["Billing export", "Plan 0003-billing"])
    const manual = section(view, "manual-start")
    expect(manual?.kind === "rows" && manual.rows[0]).toMatchObject({
      plan: "0001-a",
      actions: [{ kind: "start", label: "start", primary: false, plan: "0001-a" }],
    })
  })
})

test("a new watch clears stale attempts and a damaged list withholds predictions without losing manual starts", async () => {
  await withDashboardState(scratch, "mode-attempts", async ({ root }) => {
    const path = attemptsPath(WATCH, await repositoryIdentity(root), LIVE_WATCH.token)
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    const ready = plan("0001-ready")
    await writeFileAtomic(path, JSON.stringify([ready.slug]), { mode: PRIVATE_FILE_MODE })
    const control = await startWatchControl(root, never())
    const read = () => loadNowView(root, { plans: [ready] })
    try {
      expect(labelsOf(await read(), "next")).toEqual([ready.title])
      const broken = JSON.stringify([ready.slug, 0])
      await writeFileAtomic(path, broken, { mode: PRIVATE_FILE_MODE })
      const view = await read()
      expect(view.failures).toEqual([
        expect.stringContaining(
          "the attempted plans cannot be read: expected a list of plan slugs",
        ),
      ])
      expect(labelsOf(view, "next")).toEqual([])
      expect(labelsOf(view, "manual-start")).toEqual([ready.title])
      expect(await readFile(path, "utf8")).toBe(broken)
    } finally {
      await control.dispose()
    }
    expect(await pathPresent(path)).toBe(false)
  })
})

test("plans the host already loaded are not read again", async () => {
  await withDashboardState(scratch, "given", async ({ root }) => {
    const view = await loadNowView(root, { now: NOW, plans: [], work: undefined })
    expect(view.counts.plans).toBe(0)
    expect(view.idle?.headline).toBe("Nothing is running.")
  })
})

test("the tracker is asked only by a reader that did not hand its work over, when a source is configured, and at that reader's own freshness", async () => {
  await withDashboardState(scratch, "tracker", async ({ root }) => {
    const look = spyOn(dashboardWorkModule, "loadDashboardWork").mockResolvedValue(undefined)
    try {
      await loadNowViewInputs(root, { now: NOW, plans: [] })
      expect(look).not.toHaveBeenCalled()
      await withFakeJira(jiraOptions("cloud"), async (jira) => {
        await writeSettings(root, ...jiraTable(jira), "", "[source]", ...SOURCE_LINES)
        await loadNowViewInputs(root, { now: NOW, plans: [], work: undefined })
        expect(look).not.toHaveBeenCalled()
        await loadNowViewInputs(root, { now: NOW, plans: [] })
        expect(look.mock.calls).toEqual([
          [
            root,
            expect.objectContaining({
              now: NOW,
              config: expect.objectContaining({
                source: expect.objectContaining({ kind: "jira" }),
              }),
              intakeRecords: [],
            }),
          ],
        ])
        const patient = 300_000
        await loadNowViewInputs(root, { now: NOW, plans: [], workFreshMs: patient })
        expect(look.mock.calls.at(-1)).toEqual([
          root,
          expect.objectContaining({
            now: NOW,
            freshMs: patient,
            config: expect.objectContaining({ source: expect.objectContaining({ kind: "jira" }) }),
            intakeRecords: [],
          }),
        ])
      })
    } finally {
      look.mockRestore()
    }
  })
})

test("a host that supplies the stage records is asked for each run's plan in place of the disk, and a failing one is a line of failures", async () => {
  await withDashboardState(scratch, "records", async ({ root }) => {
    const running = plan("0001-add", {
      execution: "running",
      tasks: [task("T1", { status: "in_progress" })],
    })
    const asked: string[] = []
    const view = await loadNowView(root, {
      now: NOW,
      plans: [running],
      work: undefined,
      stageRecord: (slug) => {
        asked.push(slug)
        return {
          cards: Object.fromEntries([["T1", stage("review", { note: "round 2" })]]),
          recent: [],
        }
      },
    })
    expect(asked).toEqual(["0001-add"])
    expect(view.failures).toEqual([])
    const card = view.blocks
      .flatMap((block) => block.sections)
      .find((entry) => entry.kind === "cards")
    expect(card?.kind === "cards" && card.cards[0]?.who).toBe("round 2")
    const failing = await loadNowView(root, {
      now: NOW,
      plans: [running],
      work: undefined,
      stageRecord: () => Promise.reject(new Error("the board is gone")),
    })
    expect(failing.failures.join(" ")).toContain("its run cannot be shown")
    expect(failing.failures.join(" ")).toContain("the board is gone")
  })
})

test("auto mode and the approvals under way are read from the repository's live controls", async () => {
  await withDashboardState(scratch, "controls", async ({ root }) => {
    const none = await loadNowViewInputs(root, { now: NOW, work: undefined })
    expect([none.auto, none.approving]).toEqual([false, []])
    const { signal } = new AbortController()
    const auto = await startAutoModeControl(root, signal)
    const branches = await startApprovalControl(root, signal, "plans/a, plans/b")
    const draft = await startApprovalControl(root, signal, "0007-old")
    try {
      const {
        auto: live,
        approving,
        failures,
      } = await loadNowViewInputs(root, {
        now: NOW,
        work: undefined,
      })
      expect(live).toBe(true)
      expect([...approving].sort(compareCodeUnits)).toEqual([
        "legacy/0007-old",
        "plans/a",
        "plans/b",
      ])
      expect(failures).toEqual([])
    } finally {
      await auto.dispose()
      await branches.dispose()
      await draft.dispose()
    }
  })
})

test("the source's approve setting reaches the view's settings", async () => {
  await withDashboardState(scratch, "approves", async ({ root }) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      const source = Object.entries({ ...JIRA_SOURCE, approve: "automatic" }).map(
        ([key, value]) => `${key} = ${JSON.stringify(value)}`,
      )
      await writeSettings(root, ...jiraTable(jira), "", "[source]", ...source)
      const inputs = await loadNowViewInputs(root, { now: NOW, work: undefined })
      expect(inputs.settings.approves).toBe("automatic")
    })
  })
})
