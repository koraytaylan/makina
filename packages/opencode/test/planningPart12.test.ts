import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { approvePlanningBranch, selectApprovalBatches } from "@makina/core/planningApproval.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import {
  listPlanningRecords,
  savePlanningRecord,
  selectPlanningRecord,
} from "@makina/core/planningRecords.ts"
import type { PlanBrief, PlanningRecord } from "@makina/core/planningTypes.ts"
import { sameDependencies } from "@makina/core/planningValidation.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const SHA1_HEX_LENGTH = 40
const roots: string[] = []
const planners: Planning[] = []
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  assignEnv("XDG_STATE_HOME", stateHome)
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

function plannerFor(root: string): { api: PlanningApi; planner: Planning } {
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  api.planner = planner
  planners.push(planner)
  return { api, planner }
}

async function author(
  planner: Planning,
  plans = briefs,
  sessionId: string = crypto.randomUUID(),
): Promise<unknown> {
  await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

test("a released slot is handed to the oldest waiter before a later caller", async () => {
  const pool = new PlanningPool(1)
  const order: string[] = []
  const release = await pool.acquire(signal())
  const waiter = pool.acquire(signal()).then((granted) => {
    order.push("waiter")
    return granted
  })
  release()
  const late = pool.acquire(signal()).then((granted) => {
    order.push("late")
    return granted
  })
  const releaseWaiter = await waiter
  expect(order).toEqual(["waiter"])
  releaseWaiter()
  ;(await late)()
  expect(order).toEqual(["waiter", "late"])
  // Every slot returned: a fresh caller is admitted immediately.
  const fresh = await pool.acquire(signal())
  fresh()
})

test("an aborted handed-off waiter passes its slot on instead of leaking it", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const cancelled = new AbortController()
  const first = pool.acquire(cancelled.signal)
  const second = pool.acquire(signal())
  release()
  // The grant ran synchronously; the abort lands before the waiter resumes.
  cancelled.abort(new Error("aborted after handoff"))
  await expect(first).rejects.toThrow("aborted after handoff")
  const releaseSecond = await second
  releaseSecond()
  releaseSecond()
  const releaseThird = await pool.acquire(signal())
  releaseThird()
})

test("with no argument, approval selection prefers batches that are not yet approved", () => {
  const record = (branch: string, approvedOid?: string): PlanningRecord => ({
    branch,
    root: "/repo",
    directory: `/state/${branch}`,
    baseBranch: "main",
    baseOid: "0".repeat(SHA1_HEX_LENGTH),
    plans: [],
    approvedOid,
  })
  const approved = record("plans/first", "a".repeat(SHA1_HEX_LENGTH))
  const pending = record("plans/second")
  const other = record("plans/third")
  expect(selectPlanningRecord([approved, pending], "")).toBe(pending)
  expect(selectPlanningRecord([approved], "")).toBe(approved)
  expect(selectPlanningRecord([approved, pending], "first")).toBe(approved)
  expect(() => selectPlanningRecord([approved, pending, other], "")).toThrow(
    "select one planning branch: plans/second, plans/third",
  )
  // Independently authored batches can share a plan number; only those batches are named.
  const plan = (slug: string): PlanBrief => ({ slug, objective: "x", dependsOn: [] })
  const left = { ...pending, plans: [plan("0007-left")] }
  const right = { ...other, plans: [plan("0007-right")] }
  expect(() => selectPlanningRecord([approved, left, right], "7")).toThrow(
    "'7' matches several planning batches: plans/second, plans/third",
  )
  expect(selectPlanningRecord([approved, left, right], "0007-right")).toBe(right)
  expect(sameDependencies(["b", "a"], ["a", "b"])).toBe(true)
  expect(sameDependencies(["a"], ["a", "b"])).toBe(false)
})

test("with no argument, approval selects every pending batch, each after the batch it depends on", () => {
  const batch = (branch: string, slug: string, dependsOn: string[] = []): PlanningRecord => ({
    branch,
    root: "/repo",
    directory: `/state/${branch}`,
    baseBranch: "main",
    baseOid: "0".repeat(SHA1_HEX_LENGTH),
    plans: [{ slug, objective: "x", dependsOn }],
  })
  const dependent = batch("plans/dependent", "0002-ui", ["0001-core"])
  const core = batch("plans/core", "0001-core")
  const approved = { ...batch("plans/old", "0000-old"), approvedOid: "a".repeat(SHA1_HEX_LENGTH) }
  expect(selectApprovalBatches([dependent, core, approved], "")).toEqual([core, dependent])
  expect(selectApprovalBatches([approved, dependent, core], "core")).toEqual([core])
  expect(selectApprovalBatches([approved], "")).toEqual([approved])
  const cyclic = batch("plans/cyclic", "0003-left", ["0004-right"])
  const other = batch("plans/other", "0004-right", ["0003-left"])
  expect(selectApprovalBatches([cyclic, other], "")).toEqual([cyclic, other])
})

test(
  "approval refuses a dependency on another unapproved batch, then lands both in order",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await author(plannerFor(root).planner, [
      { slug: "math-ui", objective: "Display the addition result", dependsOn: ["0001-math-core"] },
    ])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools-2")).rejects.toThrow(
      "plan 0002-math-ui depends on 0001-math-core, which is not on main; approve the planning branch that owns it first",
    )
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await approvePlanningBranch(root, "math-tools")).toContain("squash-merged 1 plan(s)")
    // The approved batch's retained branch no longer blocks no-argument selection.
    expect(await approvePlanningBranch(root, "")).toContain("Approved plans/math-tools-2")
    expect(await gitOk(root, ["rev-list", "--count", `${before}..HEAD`])).toBe("2\n")
    // Discovery receives only unapproved batches; approved plans are read from the base.
    const third = plannerFor(root)
    await third.planner.execute(
      crypto.randomUUID(),
      { action: "discover", objective: "More math" },
      signal(),
    )
    expect(third.api.prompts.find((text) => text.includes("discovery architect"))).toContain(
      "consider duplication and dependencies without assuming their implementation exists): []",
    )
  },
  TEST_TIMEOUT_MS * 2,
)

test(
  "an approval that landed before its record was saved is recorded, not squashed again",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const report = await approvePlanningBranch(root, "math-tools")
    const landed = await revParse(root, "HEAD")
    expect(report).toContain(landed)
    const [record] = await listPlanningRecords(root)
    const { approvedOid: _lost, ...interrupted } = record
    await savePlanningRecord(interrupted)
    await writeFile(join(root, "later.txt"), "later base work")
    await gitOk(root, ["add", "later.txt"])
    await gitOk(root, ["commit", "-qm", "chore: later base work"])
    const head = await revParse(root, "HEAD")
    expect(await approvePlanningBranch(root, "math-tools")).toBe(
      `Already approved plans/math-tools as ${landed}; planning branch retained; implementation not started.`,
    )
    expect(await revParse(root, "HEAD")).toBe(head)
    expect((await listPlanningRecords(root))[0].approvedOid).toBe(landed)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a cancelled approval stops before its fast-forward and lands nothing",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    const head = await revParse(root, "HEAD")
    const controller = new AbortController()
    const messages: string[] = []
    await expect(
      approvePlanningBranch(root, "math-tools", {
        signal: controller.signal,
        log: (message) => {
          messages.push(message)
          // The kill switch fires once the approval starts landing.
          if (message.startsWith("approval of ")) {
            controller.abort(new Error("stopped"))
          }
        },
      }),
    ).rejects.toThrow("stopped")
    expect(messages[0]).toStartWith("approval of ")
    expect(await revParse(root, "HEAD")).toBe(head)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    const stopped = new AbortController()
    stopped.abort(new Error("stopped before start"))
    await expect(
      approvePlanningBranch(root, "math-tools", { signal: stopped.signal }),
    ).rejects.toThrow("stopped before start")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a commit merely titled like an approval is not mistaken for the batch's landing",
  async () => {
    const root = await fixture()
    await author(plannerFor(root).planner, [briefs[0]])
    await writeFile(join(root, "decoy.txt"), "decoy")
    await gitOk(root, ["add", "decoy.txt"])
    await gitOk(root, ["commit", "-qm", "docs(plans): approve plans/math-tools"])
    const report = await approvePlanningBranch(root, "math-tools")
    expect(report).toContain("squash-merged 1 plan(s)")
  },
  TEST_TIMEOUT_MS,
)
