/** A run can start from a person's approval before the next intake step. */
import { expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { runTracker } from "../src/planFollowers.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, REPOSITORY, TOKEN, TOKEN_VARIABLE } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { required } from "./required.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const SLUG = "0001-math-tools"

test(
  "manual approval links a run to its item before another intake step, including after a reload",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const { inputs, root, record, logs } = await intakeHarness(github, {
        approve: "manual",
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      expect((await intakeStep(inputs)).kind).toBe("awaiting-approval")
      const saved = required(await record(issue), "ready record")
      const run = { ...inputs, slug: SLUG, environment: { [TOKEN_VARIABLE]: TOKEN } }
      const tracker = runTracker(run)
      const requests = github.requests.length
      expect(await tracker.item()).toBeUndefined()
      await approvePlanningBranch(root, SLUG)
      const expected = { key: saved.key, url: saved.url }
      expect(await tracker.item()).toMatchObject(expected)
      expect(await runTracker({ ...run, environment: {} }).item()).toMatchObject(expected)
      expect(await runTracker({ ...run, slug: "0002-math-tools" }).item()).toBeUndefined()
      expect(github.requests).toHaveLength(requests)
      expect(await record(issue)).toEqual(saved)
      const followers = await runTracker(run).followers()
      await followers?.tell("A task landed.")
      expect(github.comments(issue).at(-1)?.body).toBe("A task landed.")
      const posted = required((await record(issue))?.posted, "comment ids")
      expect(posted).toHaveLength((saved.posted?.length ?? 0) + 1)
      expect(await intakeStep(inputs)).toMatchObject({ kind: "planned", plans: [SLUG] })
      expect((await record(issue))?.posted).toEqual([...posted, expect.any(String)])
      expect(logs).not.toContainEqual(expect.stringContaining("cannot be told"))
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an approval no longer on the base cannot link a ready item or post a progress comment",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const { inputs, root, record, logs } = await intakeHarness(github, {
        approve: "manual",
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      await intakeStep(inputs)
      const saved = required(await record(issue), "ready record")
      await approvePlanningBranch(root, SLUG)
      await gitOk(root, ["switch", "-q", "-c", "after-approval"])
      await gitOk(root, ["branch", "-f", "main", "HEAD^"])
      const requests = github.requests.length
      const tracker = runTracker({
        ...inputs,
        slug: SLUG,
        environment: { [TOKEN_VARIABLE]: TOKEN },
      })
      expect(await tracker.followers()).toBeUndefined()
      expect(logs.at(-1)).toContain("approval of plans/math-tools is not on main")
      expect(github.requests).toHaveLength(requests)
      expect(await record(issue)).toEqual(saved)
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "two ready items claiming the same approved branch leave the run with no followers",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const other = admittedIssue(github, "Other math")
      const { inputs, root, record, logs } = await intakeHarness(github, {
        approve: "manual",
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      await intakeStep({ ...inputs, only: String(issue) })
      const saved = required(await record(issue), "ready record")
      const duplicate = { ...saved, key: String(other) }
      await saveIntakeRecord(root, duplicate)
      await approvePlanningBranch(root, SLUG)
      const requests = github.requests.length
      const tracker = runTracker({
        ...inputs,
        slug: SLUG,
        environment: { [TOKEN_VARIABLE]: TOKEN },
      })
      expect(await tracker.followers()).toBeUndefined()
      expect(logs.at(-1)).toContain("several intake records claim plans/math-tools")
      expect(github.requests).toHaveLength(requests)
      expect(await record(issue)).toEqual(saved)
      expect(await record(other)).toEqual(duplicate)
    })
  },
  TEST_TIMEOUT_MS,
)
