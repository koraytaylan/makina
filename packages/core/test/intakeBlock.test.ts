/** Intake's blocks and retries: a planning without a branch, an interrupted planning, a stop and a refused start. */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import { MAX_PLANNING_ATTEMPTS } from "../src/intakeTake.ts"
import { itemDigest } from "../src/intakeText.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { rejectionOf } from "./httpServer.ts"
import { admittedIssue, intakeHarness, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

test.each([
  ["declined", "it duplicates plan 0003"],
  ["failed", "discovery reply is not exactly one JSON object"],
] as const)(
  "a planning %s blocks the item with its cause, posted on the item",
  async (kind, cause) => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, { script: [{ kind, cause }] })
      const step = await intakeStep(harness.inputs)
      expect(step).toMatchObject({ kind: "blocked", cause: `planning ${kind}: ${cause}` })
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "blocked",
        cause: `planning ${kind}: ${cause}`,
      })
      expect(github.comments(issue).at(-1)?.body).toContain(
        `Makina could not plan this item: planning ${kind}: ${cause}`,
      )
    })
  },
)

test("a blocked cause posted on the item names no local path outside the repository", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    const cause = `checkout ${harness.root}/docs/plans/x and /home/someone/.local/state/makina/planning/k failed`
    harness.script.push({ kind: "failed", cause })
    await intakeStep(harness.inputs)
    const posted = github.comments(issue).at(-1)?.body ?? ""
    expect(posted).toContain("checkout docs/plans/x and <local path> failed")
    expect(posted).not.toContain(harness.root)
  })
})

test(
  "a blocked item is skipped until its title or body changes, then taken again",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [
          { kind: "declined", cause: "too vague" },
          { kind: "ready", slug: "math-tools" },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("blocked")
      expect(await intakeStep(harness.inputs)).toEqual({ kind: "idle" })
      expect(harness.planner.requests).toHaveLength(1)
      github.issue(issue).body = "Add integer addition to src/math.ts."
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        attempts: 1,
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an interrupted planning is planned again up to the cap, then blocked",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math", "Add it.")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const interrupted = {
        source: "github" as const,
        key: String(issue),
        url: `${github.url}/acme/widgets/issues/${issue}`,
        title: "Add math",
        digest: itemDigest({ title: "Add math", body: "Add it." }),
        state: "planning" as const,
        attempts: 1,
      }
      await saveIntakeRecord(harness.root, interrupted)
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        attempts: 2,
      })
      expect(github.comments(issue).some((comment) => comment.body.includes("took"))).toBe(false)
      const exhausted = { ...interrupted, attempts: MAX_PLANNING_ATTEMPTS }
      await saveIntakeRecord(harness.root, exhausted)
      expect(await intakeStep(harness.inputs)).toMatchObject({
        kind: "blocked",
        cause: `its planning was interrupted ${MAX_PLANNING_ATTEMPTS} times without settling`,
      })
      expect(harness.planner.requests).toHaveLength(1)
    })
  },
  TEST_TIMEOUT_MS,
)

test("a stop during planning leaves the item planning and is never recorded as a block", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const controller = new AbortController()
    const harness = await intakeHarness(github, {
      signal: controller.signal,
      script: [{ kind: "stopped" }],
    })
    const step = intakeStep(harness.inputs)
    await harness.planner.started
    controller.abort(new Error("watch stopped"))
    expect(await rejectionOf(step, "a stopped step")).toEqual(new Error("watch stopped"))
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
      state: "planning",
      attempts: 1,
    })
    expect(github.comments(issue).map((comment) => comment.body)).toEqual([
      expect.stringContaining("Makina took this item"),
    ])
  })
})

test("a planning the planner refused to start gives its attempt back", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { script: [{ kind: "refused" }] })
    expect(await rejectionOf(intakeStep(harness.inputs), "a refused start")).toEqual(
      new Error("refused: planning is already active in this conversation"),
    )
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
      state: "planning",
      attempts: 0,
    })
  })
})

test("an interrupted planning of an item the tracker no longer admits is blocked", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, {
      source: "github",
      key: String(issue),
      url: `${github.url}/acme/widgets/issues/${issue}`,
      title: "Add math",
      digest: itemDigest({ title: "Add math", body: "Add it." }),
      state: "planning",
      attempts: 1,
    })
    github.closeIssue(issue)
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "blocked",
      cause:
        'its planning was interrupted and it is no longer among the open GitHub issues of acme/widgets labelled "makina"',
    })
    expect(harness.planner.requests).toEqual([])
  })
})
