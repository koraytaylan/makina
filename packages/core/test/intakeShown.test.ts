/**
 * An intake step and a source check on the Now view: an item being claimed or closed is told as
 * that, never as a reading that was interrupted or a plan left open, and the proof of a source shows
 * while the tracker is asked.
 */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowView } from "../src/nowViewTypes.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import type { WorkSource } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { BAD_REQUEST, withService } from "./httpServer.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  intakeSource,
  REPOSITORY,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"
import { pollUntil } from "./timing.ts"
import { watchTool, writeSettings } from "./watchToolFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`
/** Polls for a request that arrives in the background. */
const POLLS = { attempts: 500, intervalMs: 10 }

/** The Now view of `root` without a host's work list. */
function view(root: string): Promise<NowView> {
  return loadNowView(root, { work: undefined })
}

/** The view's blocks as `headline: sentence` lines. */
function lines(shown: NowView): string[] {
  return shown.blocks.map((block) => `${block.headline}: ${block.sentence ?? ""}`)
}

/** The fake GitHub's source, whose comments first read the view of `rooted.root` into `during`. */
function watched(
  github: FakeGithub,
  rooted: { root: string },
  during: NowView[],
  comment: WorkSource["comment"],
): WorkSource {
  const source = intakeSource(github)
  return {
    ...source,
    comment: async (item, text) => {
      during.push(await view(rooted.root))
      return await comment(item, text)
    },
  }
}

test(
  "an item being claimed shows as being taken and never as an interrupted reading",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      admittedIssue(github, "Add math")
      const during: NowView[] = []
      const rooted = { root: "" }
      const source = watched(github, rooted, during, () =>
        Promise.reject(new Error("the tracker refused the comment")),
      )
      const harness = await intakeHarness(github, { source })
      rooted.root = harness.root
      await intakeStep(harness.inputs).catch(() => undefined)
      const [shown] = during
      expect(shown?.state).toBe("working")
      expect(shown?.blocks).toHaveLength(1)
      expect(lines(shown as NowView).join()).toContain("Claiming it on the tracker")
      expect(lines(shown as NowView).join()).not.toContain("interrupted")
      expect((await view(rooted.root)).blocks.filter((b) => b.id.startsWith("operation:"))).toEqual(
        [],
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item being closed shows as being closed and not as implemented and left open",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const during: NowView[] = []
      const rooted = { root: "" }
      const real = intakeSource(github)
      const source = watched(github, rooted, during, (item, text) => real.comment(item, text))
      const harness = await intakeHarness(github, { source })
      rooted.root = harness.root
      await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
      await publishPlan(harness.root, PLAN, COMPLETED)
      await board(harness.root, COMPLETE_ROW)
      expect((await intakeStep(harness.inputs)).kind).toBe("closed")
      const [shown] = during
      expect(shown?.blocks.map((block) => block.state)).toEqual(["working"])
      expect(lines(shown as NowView).join()).toContain("recording that on the tracker")
      expect(lines(shown as NowView).join()).not.toContain("not closed yet")
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "the watch tool's proof of a source shows while the tracker is asked, and is gone after it",
  async () => {
    const answer = Promise.withResolvers<void>()
    await withService(
      async () => {
        await answer.promise
        return new Response("{}", { status: BAD_REQUEST })
      },
      async (service) => {
        await withFakeGithub(GITHUB, async (github) => {
          const { root } = await intakeHarness(github)
          await writeSettings(
            root,
            "[jira]",
            `site = "${service.url("")}"`,
            'deployment = "datacenter"',
            'token_env = "JIRA_TOKEN"',
          )
          const { call } = watchTool(root)
          const result = call({
            action: "check",
            source: { kind: "jira", approve: "manual", jql: "project = ABC" },
          })
          await pollUntil(() => service.requests.length > 0, POLLS)
          const shown = await view(root)
          expect(shown.blocks.map((block) => block.headline)).toEqual(["Checking the source"])
          expect(shown.state).toBe("working")
          answer.resolve()
          await result
          expect((await view(root)).blocks).toEqual([])
        })
      },
    )
  },
  TEST_TIMEOUT_MS,
)
