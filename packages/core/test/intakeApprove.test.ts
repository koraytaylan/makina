/** Intake's approval: in code only of the item's own branch, a person's approval awaited and seen, and refusals noticed once. */
import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { excerpt } from "../src/excerpt.ts"
import { gitOk } from "../src/git.ts"
import { intakeStep } from "../src/intake.ts"
import { type IntakeContext, noticeOnce } from "../src/intakeContext.ts"
import { readIntakeRecord } from "../src/intakeRecord.ts"
import { type IntakeRecord, MAX_INTAKE_CAUSE_CHARACTERS } from "../src/intakeRecordShape.ts"
import { awaitingNotice, itemDigest, postableText } from "../src/intakeText.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, TOKEN } from "./intakeFixture.ts"
import { reviewedBatch } from "./planFixture.ts"
import {
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

function awaitingNotices(notices: readonly string[]): string[] {
  return notices.filter(
    (notice) => notice.includes("awaits approval") || notice.includes("Starting it was refused"),
  )
}

test(
  "approval in code lands only the item's own branch; another pending batch stays pending",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const other = await reviewedBatch(
        await createPlanningBranch(harness.root, "other-math", "main", [
          { ...mathCore, slug: "other-math" },
        ]),
      )
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      const records = await listPlanningRecords(harness.root)
      const approved = (branch: string) =>
        records.find((record) => record.branch === branch)?.approvedOid
      expect(approved("plans/math-tools")).toBeDefined()
      expect(approved(other.branch)).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "manual approval waits, notices once, never approves, then records a person's approval",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        approve: "manual",
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const waiting = { kind: "awaiting-approval", branch: "plans/math-tools" }
      expect(await intakeStep(harness.inputs)).toMatchObject(waiting)
      expect(await intakeStep(harness.inputs)).toMatchObject(waiting)
      expect(awaitingNotices(harness.notices)).toEqual([
        expect.stringContaining("Approve it with /makina-approve plans/math-tools."),
      ])
      expect((await listPlanningRecords(harness.root))[0]?.approvedOid).toBeUndefined()
      // The item's readers are told what happens; the command is in the conversation's notice alone.
      expect(github.comments(issue)[1]?.body).toContain(
        "Work on it starts once a person has approved it.",
      )
      await approvePlanningBranch(harness.root, "plans/math-tools")
      expect(await intakeStep(harness.inputs)).toMatchObject({
        kind: "planned",
        plans: ["0001-math-tools"],
      })
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a refused approval in code is noticed once, keeps the item ready and is never a block",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const { root } = harness
      await gitOk(root, ["switch", "-q", "-c", "elsewhere"])
      const refused = await intakeStep(harness.inputs)
      expect(refused).toMatchObject({
        kind: "awaiting-approval",
        branch: "plans/math-tools",
        // The cause is a posted text: the local path of the checkout is left out of it.
        cause: "approval requires the configured base branch main checked out in .",
      })
      expect(await intakeStep(harness.inputs)).toEqual(refused)
      expect(awaitingNotices(harness.notices)).toEqual([
        expect.stringContaining(
          "Starting it was refused: approval requires the configured base branch",
        ),
      ])
      expect(await readIntakeRecord(root, "github", String(issue))).toMatchObject({
        state: "ready",
        branch: "plans/math-tools",
      })
      expect(github.comments(issue).some((comment) => comment.body.includes("blocked"))).toBe(false)
      await gitOk(root, ["switch", "-q", "main"])
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval in code lands past uncommitted changes in the base checkout and leaves them as they were",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const { root } = harness
      await writeFile(join(root, "README.md"), "# Mine\n")
      await writeFile(join(root, "staged.txt"), "staged\n")
      await gitOk(root, ["add", "staged.txt"])
      await writeFile(join(root, "untracked.txt"), "untracked\n")
      const status = ["status", "--porcelain=v1", "--untracked-files=all"]
      const held = await gitOk(root, status)
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect((await listPlanningRecords(root))[0]?.approvedOid).toBeDefined()
      expect(await gitOk(root, status)).toBe(held)
      expect(await readFile(join(root, "README.md"), "utf8")).toBe("# Mine\n")
    })
  },
  TEST_TIMEOUT_MS,
)

test("a refusal too long for a record to keep is bounded, saved and noticed once", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    const context: IntakeContext = { ...harness.inputs, kind: "github", automatic: true }
    const ready: IntakeRecord = {
      source: "github",
      key: String(issue),
      url: `${github.url}/acme/widgets/issues/${issue}`,
      title: "Add math",
      digest: itemDigest({ title: "Add math", body: "Add it." }),
      state: "ready",
      attempts: 1,
      branch: "plans/math-tools",
    }
    const cause = `invalid plan 0001-math-tools: ${"x".repeat(MAX_INTAKE_CAUSE_CHARACTERS)}`
    const notice = awaitingNotice(
      `GitHub item ${issue} "Add math"`,
      "plans/math-tools",
      postableText(harness.root, cause),
    )
    expect(notice.length).toBeGreaterThan(MAX_INTAKE_CAUSE_CHARACTERS)
    const noticed = await noticeOnce(context, ready, notice)
    expect(noticed.noticed).toBe(excerpt(notice, MAX_INTAKE_CAUSE_CHARACTERS))
    expect(noticed.noticed).toEndWith(
      "it can also be approved with /makina-approve plans/math-tools.",
    )
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toEqual(noticed)
    expect(await noticeOnce(context, noticed, notice)).toBe(noticed)
    expect(harness.notices).toEqual([excerpt(notice, MAX_INTAKE_CAUSE_CHARACTERS)])
  })
})

test(
  "a ready item whose planning branch is gone without an approval is blocked, saying so",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        approve: "manual",
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const { root } = harness
      await intakeStep(harness.inputs)
      const [batch] = await listPlanningRecords(root)
      await gitOk(root, ["worktree", "remove", "--force", batch?.directory ?? ""])
      await gitOk(root, ["branch", "-D", "plans/math-tools"])
      const step = await intakeStep(harness.inputs)
      expect(step).toMatchObject({
        kind: "blocked",
        cause:
          "the branch plans/math-tools it was read into no longer exists and was never approved",
      })
      expect(github.comments(issue).at(-1)?.body).toContain("no longer exists")
      expect(await readIntakeRecord(root, "github", String(issue))).not.toHaveProperty("branch")
    })
  },
  TEST_TIMEOUT_MS,
)
