import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import {
  canRequestStop,
  executionMayBeLive,
  executionRunsTasks,
  LIVE_RUN_STATES,
  offeredForImplementation,
  REASON_RUN_STATES,
  runReason,
  runRefusal,
} from "../src/dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS, type RunState } from "../src/dashboardTypes.ts"
import type { DeliveryRecord } from "../src/deliveryRecord.ts"
import { IN_REVIEW_TITLE } from "../src/runInReview.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { editRunCheckpoint, useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-review-")

afterEach(() => {
  mock.restore()
})

const URL = "https://github.com/owner/name/pull/7"

/** Longer than any reason a surface keeps whole. */
const LONG_QUERY_CHARS = 200

const DELIVERY: DeliveryRecord = {
  forge: "github",
  number: 7,
  url: URL,
  branch: "plan/0001-add-widget",
  head: "a".repeat(COMMIT_OID_LENGTH),
  rounds: 0,
}

/** Puts the fixture run in review: its request delivered, with a stale stop cause from earlier. */
function inReview(checkpoint: Checkpoint): void {
  checkpoint.phase = "review"
  checkpoint.delivery = DELIVERY
  checkpoint.stopReason = "stopped by user"
}

/** A dashboard plan in review whose checkpoint names `url`. */
function reviewPlan(url = URL, overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return {
    slug: "review-plan",
    tasks: [],
    title: "review-plan",
    status: "in_progress",
    progress: "2/2 tasks",
    outcome: "—",
    scope: "Scope",
    staged: false,
    execution: RUN_STATE_LABELS.review,
    files: [],
    checkpoint: {
      slug: "review-plan",
      planDir: "docs/plans/review-plan",
      baseBranch: "main",
      base: "c".repeat(COMMIT_OID_LENGTH),
      phase: "review",
      planBranch: "plan/review-plan",
      integrationWorktree: "/tmp/wt",
      startedAt: 0,
      updatedAt: 0,
      tasks: {},
      delivery: { ...DELIVERY, url },
    },
    ...overrides,
  }
}

test("a run in review that no lock holds shows as in review, and as running while its lock is live", () =>
  withDashboardState(scratch, "review", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await editRunCheckpoint(runDir, inReview)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("running")
    await rm(join(runDir, "run.lock"))
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("in review")
    expect(runReason(plan?.lockError, plan?.checkpoint)).toBe(`Awaiting the merge of ${URL}`)
  }))

test("in review is a resting state with a reason: not live, no task pool, no stop", () => {
  expect(RUN_STATE_LABELS.review).toBe("in review")
  expect(REASON_RUN_STATES.has("review")).toBe(true)
  expect(LIVE_RUN_STATES.has("review")).toBe(false)
  expect(executionMayBeLive("in review")).toBe(false)
  expect(executionRunsTasks("in review")).toBe(false)
  expect(canRequestStop(reviewPlan())).toBe(false)
})

test("a run in review names the request it awaits before a stale stop cause, and after a lock error", () => {
  const { checkpoint } = reviewPlan()
  expect(runReason(undefined, checkpoint)).toBe(`Awaiting the merge of ${URL}`)
  expect(runReason("lock unreadable", checkpoint)).toBe("lock unreadable")
  expect(runReason(undefined, { stopReason: "user", phase: "stopped", delivery: DELIVERY })).toBe(
    "user",
  )
})

test("a plan in review is refused a start or resume, saying it awaits the merge of its request", () => {
  expect(runRefusal(reviewPlan())).toEqual({
    title: IN_REVIEW_TITLE,
    message: `review-plan is in review: awaiting the merge of ${URL}`,
  })
  expect(offeredForImplementation(reviewPlan())).toBe(false)
})

test("a plan in review is refused even when a dependency would block it, and its record is not completed", () => {
  const plan = reviewPlan(URL, { dependencyBlockers: ["0001-a is 'todo'"], status: "todo" })
  expect(runRefusal(plan)?.title).toBe(IN_REVIEW_TITLE)
  expect(offeredForImplementation(plan)).toBe(false)
})

test("the refusal bounds a long request URL as every reason is bounded", () => {
  const long = `https://github.com/owner/name/pull/7?${"x".repeat(LONG_QUERY_CHARS)}`
  const message = runRefusal(reviewPlan(long))?.message ?? ""
  expect(message.startsWith("review-plan is in review: awaiting the merge of https://")).toBe(true)
  expect(message.endsWith("…")).toBe(true)
  expect(message.length).toBeLessThan(long.length)
})

test.each(Object.keys(RUN_STATE_LABELS) as RunState[])(
  "the run state %s has a non-empty label",
  (state) => {
    expect(RUN_STATE_LABELS[state].length).toBeGreaterThan(0)
  },
)

test("the dependents of a plan in review stay blocked until its completion is published", () =>
  withDashboardState(scratch, "review-dependents", async ({ root }) => {
    const plans = join(root, "docs", "plans")
    const plan = async (slug: string, planText: string) => {
      await mkdir(join(plans, slug), { recursive: true })
      await writeFile(join(plans, slug, "PLAN.md"), planText)
      await writeFile(join(plans, slug, "STATUS.md"), "---\nstatus: todo\n---\n")
    }
    await plan("0001-base", "---\nobjective: Base.\n---\n")
    await plan("0002-user", "---\nobjective: Use it.\ndepends_on: [0001-base]\n---\n# Plan\n")
    const runDir = join(root, ".makina", "factory", "0001-base")
    await mkdir(runDir, { recursive: true })
    const checkpoint: Checkpoint = {
      ...reviewPlan().checkpoint,
      slug: "0001-base",
      planDir: "docs/plans/0001-base",
      planBranch: "plan/0001-base",
      integrationWorktree: join(root, "wt"),
      tasks: {},
    } as Checkpoint
    await writeFile(join(runDir, "state.json"), JSON.stringify(checkpoint))
    const loaded = await loadDashboardPlans(root)
    expect(loaded.find((entry) => entry.slug === "0001-base")?.execution).toBe("in review")
    const dependent = loaded.find((entry) => entry.slug === "0002-user")
    expect(dependent?.dependencyBlockers).toEqual([
      "0001-base has no completion record in docs/plans/STATUS.md",
    ])
    expect(dependent && offeredForImplementation(dependent)).toBe(false)
  }))
