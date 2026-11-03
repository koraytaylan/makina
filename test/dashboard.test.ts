import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { chmod, mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { registeredTask, requestStop } from "../src/checkpoint.ts"
import { APPROVE_COMMAND_NAME } from "../src/commandText.ts"
import {
  canRequestStop,
  checkoutRoot,
  type DashboardPlan,
  type DashboardTask,
  isTaskPacketPath,
  loadDashboardPlans,
  readPlanTasks,
  runElapsedMs,
  runReason,
  runRefusal,
  runTokens,
  sameDashboardPlans,
  taskCompletionCounts,
  taskElapsedMs,
} from "../src/dashboard.ts"
import { gitOk } from "../src/git.ts"
import {
  createPlanningBranch,
  planningDirectory,
  savePlanningRecord,
} from "../src/planningBranch.ts"
import { repoKey } from "../src/stateHome.ts"
import { emptyTokens, type TokenTotals } from "../src/tokenUsage.ts"
import type { Checkpoint } from "../src/types.ts"
import { withEnv, withStateHome } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
const gitModule = await import("../src/git.ts")
const STALE_LOCK_TIME = new Date(0)
/** Exceeds every valid pid, so the probe deterministically reports a dead owner. */
const DEAD_PID = 2_147_483_647

const scratch = scratchDirectories("makina-dashboard-")
let root = ""
/** The private XDG state home of the running test; its `drafts` directory is MAKINA_DRAFTS_DIR. */
let stateBase = ""

afterEach(() => {
  mock.restore()
})

/**
 * Run `body` with a fresh checkout root (`root`) and a private Makina state home from withStateHome
 * (`stateBase`), whose drafts directory is MAKINA_DRAFTS_DIR. The root is removed with the test's
 * other fixtures; the state home with its own directory.
 */
function withDashboardState(label: string, body: () => Promise<void>): Promise<void> {
  return withStateHome(`makina-dashboard-${label}-`, async (base) => {
    stateBase = base
    try {
      root = await scratch()
      return await withEnv({ MAKINA_DRAFTS_DIR: join(base, "drafts") }, body)
    } finally {
      root = ""
      stateBase = ""
    }
  })
}

test("dashboard reviews only pending batch plans and hides approved branch copies", () =>
  withDashboardState("fixture", async () => {
    const inherited = join(root, "docs", "plans", "0001-inherited")
    await mkdir(inherited, { recursive: true })
    await writeFile(join(inherited, "PLAN.md"), "# Inherited plan")
    await initTestRepository(root)
    await gitOk(root, ["add", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "test: seed plan"])
    const batch = await createPlanningBranch(root, "dashboard", "main", [
      { slug: "new-plan", objective: "Browse pending documents", dependsOn: [] },
    ])
    const slug = batch.plans[0]?.slug ?? ""
    const pending = join(batch.directory, "docs", "plans", slug)
    await mkdir(join(pending, "tasks"), { recursive: true })
    await writeFile(join(pending, "PLAN.md"), "# Pending scope")
    await writeFile(join(pending, "ARCHITECTURE.md"), "# Pending architecture")
    await writeFile(join(pending, "tasks", "0101-review.md"), "# Pending task")

    const plans = await loadDashboardPlans(root)
    expect(plans.map((plan) => plan.slug)).toEqual([slug, "0001-inherited"])
    expect(plans[0]).toMatchObject({
      staged: true,
      planningBranch: batch.branch,
      status: "Pending approval",
      execution: "not started",
      scope: "# Pending scope",
      files: [
        { path: "PLAN.md", content: "# Pending scope" },
        { path: "ARCHITECTURE.md", content: "# Pending architecture" },
        { path: "tasks/0101-review.md", content: "# Pending task" },
      ],
    })
    await savePlanningRecord({ ...batch, approvedOid: "approved" })
    expect((await loadDashboardPlans(root)).map((plan) => plan.slug)).toEqual(["0001-inherited"])
  }))

test("isolates invalid planning records and never probes Git for approved batches", () =>
  withDashboardState("records", async () => {
    const inherited = join(root, "docs", "plans", "0001-inherited")
    await mkdir(inherited, { recursive: true })
    await writeFile(join(inherited, "PLAN.md"), "# Inherited plan")
    await initTestRepository(root)
    await gitOk(root, ["add", "docs/plans"])
    await gitOk(root, ["commit", "-qm", "test: seed plan"])
    const batch = await createPlanningBranch(root, "pending", "main", [
      { slug: "pending-plan", objective: "Stay visible", dependsOn: [] },
    ])
    const approved = await createPlanningBranch(root, "approved", "main", [
      { slug: "approved-plan", objective: "Already merged", dependsOn: [] },
    ])
    await savePlanningRecord({ ...approved, approvedOid: "approved" })
    const base = planningDirectory(root)
    await writeFile(join(base, "broken.json"), "{not json")
    await writeFile(
      join(base, "moved.json"),
      JSON.stringify({ ...batch, root: "/elsewhere", branch: "plans/moved" }),
    )
    const probe = spyOn(gitModule, "branchExists")

    const plans = await loadDashboardPlans(root)
    expect(plans.map((plan) => plan.slug)).toEqual([
      "plans/moved",
      "plans/broken",
      batch.plans[0]?.slug,
      "0001-inherited",
    ])
    expect(plans[0]).toMatchObject({
      staged: true,
      invalidRecord: true,
      title: "Invalid planning record moved.json",
      execution: "failed",
      tasks: [],
      files: [],
    })
    expect(plans[0]?.checkpointError).toStartWith("invalid planning record: moved.json: ")
    expect(plans[1]?.checkpointError).toStartWith("invalid planning record: broken.json: ")
    // The strict reader's own prefix is not repeated inside the dashboard's.
    for (const plan of plans.slice(0, 2)) {
      expect(plan.checkpointError?.match(/invalid planning record/gu)).toHaveLength(1)
    }
    expect(plans[2]).toMatchObject({ planningBranch: batch.branch, execution: "not started" })
    expect(probe.mock.calls.map(([, branch]) => branch)).toEqual([batch.branch])
  }))

test("shows pending batches from every checkout key, including legacy linked-checkout records", () =>
  withDashboardState("linked", async () => {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, "README.md"), "# Fixture")
    await initTestRepository(root)
    await gitOk(root, ["add", "README.md"])
    await gitOk(root, ["commit", "-qm", "test: seed"])
    const linked = join(stateBase, "linked")
    await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
    const current = await createPlanningBranch(root, "current", "main", [
      { slug: "current-plan", objective: "Keyed by repository", dependsOn: [] },
    ])
    // A legacy record: keyed by the linked checkout and naming only its root.
    const legacyBase = planningDirectory(linked)
    const directory = join(legacyBase, "legacy")
    await mkdir(legacyBase, { recursive: true })
    const baseOid = (await gitOk(root, ["rev-parse", "refs/heads/main"])).trim()
    await gitOk(root, ["worktree", "add", "-q", "-b", "plans/legacy", directory, baseOid])
    await savePlanningRecord({
      branch: "plans/legacy",
      root: linked,
      directory,
      baseBranch: "main",
      baseOid,
      plans: [{ slug: "0002-legacy-plan", objective: "Keyed by checkout", dependsOn: [] }],
    })

    const listings = await Promise.all([root, linked].map(loadDashboardPlans))
    for (const plans of listings) {
      expect(
        plans.map((plan) => [plan.slug, plan.planningBranch, plan.invalidRecord ?? false]),
      ).toEqual([
        ["0002-legacy-plan", "plans/legacy", false],
        [current.plans[0]?.slug, current.branch, false],
      ])
    }
  }))

test("unreadable plan, draft and planning directories stay visible beside readable plans", () =>
  withDashboardState("unreadable", async () => {
    const drafts = join(stateBase, "drafts")
    await mkdir(join(root, "docs"), { recursive: true })
    // A regular file where a directory is expected fails with ENOTDIR, never ENOENT.
    await writeFile(join(root, "docs", "plans"), "not a directory")
    await mkdir(dirname(planningDirectory(root)), { recursive: true })
    await writeFile(planningDirectory(root), "not a directory")
    const draft = join(drafts, repoKey(root), "0001-draft")
    await mkdir(draft, { recursive: true })
    await writeFile(join(draft, "PLAN.md"), "# Readable draft")

    const plans = await loadDashboardPlans(root)
    expect(plans.map((plan) => plan.slug)).toEqual([
      "published-plans",
      "plans/planning-records",
      "0001-draft",
    ])
    expect(plans[0]).toMatchObject({
      title: "Published plans unreadable",
      staged: true,
      invalidRecord: true,
      execution: "failed",
    })
    expect(plans[0]?.checkpointError).toStartWith("published plans unreadable: ")
    expect(plans[0]?.checkpointError).toContain("ENOTDIR")
    expect(plans[1]).toMatchObject({ title: "Planning records unreadable", invalidRecord: true })
    expect(plans[1]?.checkpointError).toStartWith("planning records unreadable: ")
    expect(plans[2]).toMatchObject({ staged: true })
    expect(plans[2]?.invalidRecord).toBeUndefined()

    await rm(drafts, { recursive: true, force: true })
    await writeFile(drafts, "not a directory")
    const legacy = await loadDashboardPlans(root)
    expect(legacy.map((plan) => plan.slug)).toContain("published-plans")
    expect(legacy.find((plan) => plan.slug === "legacy-drafts")).toMatchObject({
      title: "Legacy drafts unreadable",
      invalidRecord: true,
    })
  }))

/** A repository with one linked worktree, each keying its own planning directory. */
async function linkedCheckoutFixture(): Promise<{ bases: string[] }> {
  await mkdir(root, { recursive: true })
  await writeFile(join(root, "README.md"), "# Fixture")
  await initTestRepository(root)
  await gitOk(root, ["add", "README.md"])
  await gitOk(root, ["commit", "-qm", "test: seed"])
  const linked = join(stateBase, "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
  const bases = [planningDirectory(root), planningDirectory(linked)]
  await Promise.all(bases.map((base) => mkdir(dirname(base), { recursive: true })))
  return { bases }
}

test("unlistable planning directories in several checkouts name every cause in one entry", () =>
  withDashboardState("fixture", async () => {
    const { bases } = await linkedCheckoutFixture()
    // A regular file where a directory is expected fails with ENOTDIR, never ENOENT.
    await Promise.all(bases.map((base) => writeFile(base, "not a directory")))
    const plans = await loadDashboardPlans(root)
    const unreadable = plans.filter((plan) => plan.slug === "plans/planning-records")
    expect(unreadable).toHaveLength(1)
    const causes = unreadable[0]?.checkpointError?.split("; ") ?? []
    expect(causes).toHaveLength(bases.length)
    expect(causes).toEqual(
      causes.toSorted((left, right) => {
        if (left < right) {
          return -1
        }
        return 1
      }),
    )
    for (const base of bases) {
      expect(causes.some((cause) => cause.includes("ENOTDIR") && cause.includes(base))).toBe(true)
    }
    for (const cause of causes) {
      expect(cause).toStartWith("planning records unreadable: ")
    }
  }))

test("a failed worktree listing still shows shared-identity batches beside its cause", () =>
  withDashboardState("fixture", async () => {
    await linkedCheckoutFixture()
    const linked = join(stateBase, "linked")
    const batch = await createPlanningBranch(root, "shared", "main", [
      { slug: "shared-plan", objective: "Keyed by repository", dependsOn: [] },
    ])
    spyOn(gitModule, "listWorktrees").mockRejectedValue(new Error("worktree listing failed"))
    const plans = await loadDashboardPlans(linked)
    expect(
      plans.map((plan) => [plan.slug, plan.planningBranch, plan.invalidRecord ?? false]),
    ).toEqual([
      ["plans/planning-records", undefined, true],
      [batch.plans[0]?.slug, batch.branch, false],
    ])
    expect(plans[0]?.checkpointError).toBe("planning records unreadable: worktree listing failed")
  }))

test("same-named invalid planning records in two checkouts name both causes in one entry", () =>
  withDashboardState("fixture", async () => {
    const { bases } = await linkedCheckoutFixture()
    await Promise.all(bases.map((base) => mkdir(base, { recursive: true })))
    await writeFile(join(bases[0] ?? "", "broken.json"), "{not json")
    await writeFile(join(bases[1] ?? "", "broken.json"), JSON.stringify({ branch: 1 }))
    const plans = await loadDashboardPlans(root)
    const broken = plans.filter((plan) => plan.slug === "plans/broken")
    expect(broken).toHaveLength(1)
    const causes = broken[0]?.checkpointError?.split("; invalid planning record: ") ?? []
    expect(causes).toHaveLength(bases.length)
    expect(broken[0]?.checkpointError).toStartWith("invalid planning record: broken.json: ")
  }))

async function writeDashboardFixtures(
  published: string,
  staged: string,
  rootPath: string,
): Promise<void> {
  await mkdir(join(published, "tasks"), { recursive: true })
  await mkdir(join(staged, "tasks"), { recursive: true })
  await mkdir(join(rootPath, ".makina", "factory", "0001-add-widget"), { recursive: true })
  await writeFile(
    join(published, "STATUS.md"),
    "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(published, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(published, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
  )
  await writeFile(join(staged, "STATUS.md"), "# Plan 0011 — New widget\n")
  await writeFile(
    join(staged, "tasks", "0101-new.md"),
    "---\nid: new-widget\ntitle: Draft widget\nstatus: planned\n---\n",
  )
  await writeFile(
    join(rootPath, ".makina", "factory", "0001-add-widget", "state.json"),
    JSON.stringify({
      slug: "0001-add-widget",
      planDir: "docs/plans/0001-add-widget",
      baseBranch: "main",
      base: FIXTURE_BASE_OID,
      planBranch: "plan/0001-add-widget",
      integrationWorktree: join(rootPath, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      invokingSessionID: "run-session",
      tasks: {
        widget: { ...registeredTask(), stage: "develop" },
      },
    }),
  )
  await writeFile(join(rootPath, ".makina", "factory", "0001-add-widget", "run.lock"), "active\n")
}

test("plan status follows the frontmatter the dependency gate reads, not a stale bullet", () =>
  withDashboardState("status", async () => {
    const statuses = {
      "0001-authored": "---\nstatus: todo\n---\n# Plan 0001 — Authored\n",
      "0002-landed": "---\nstatus: completed\n---\n# Plan 0002 — Landed\n- **Status:** Todo.\n",
      "0003-legacy": "# Plan 0003 — Legacy\n- **Status:** ✅ Complete\n- **Outcome:** Shipped.\n",
      "0004-custom": "---\nstatus: Paused\n---\n# Plan 0004 — Custom\n",
      "0005-broken": "---\n- not a mapping\n---\n# Plan 0005 — Broken\n",
      "0006-missing": "# Plan 0006 — Missing\n",
    }
    await Promise.all(
      Object.entries(statuses).map(async ([slug, text]) => {
        await mkdir(join(root, "docs", "plans", slug), { recursive: true })
        await writeFile(join(root, "docs", "plans", slug, "STATUS.md"), text)
      }),
    )
    const plans = await loadDashboardPlans(root)
    expect(plans.map((plan) => [plan.slug, plan.status, plan.outcome])).toEqual([
      ["0006-missing", "—", "—"],
      ["0005-broken", "frontmatter must be a mapping", "—"],
      ["0004-custom", "Paused", "—"],
      ["0003-legacy", "completed", "Shipped"],
      ["0002-landed", "completed", "—"],
      ["0001-authored", "todo", "—"],
    ])
  }))

test("lists published and staged plans with task and execution status", () =>
  withDashboardState("fixture", async () => {
    const published = join(root, "docs", "plans", "0001-add-widget")
    const staged = join(stateBase, "drafts", repoKey(root), "0011-new-widget")
    await writeDashboardFixtures(published, staged, root)

    const plans = await loadDashboardPlans(root)
    expect(plans.map((plan) => plan.slug)).toEqual(["0011-new-widget", "0001-add-widget"])
    expect(plans[0]).toMatchObject({ staged: true, status: "Draft — staged" })
    expect(plans[0]?.tasks).toEqual([
      {
        id: "new-widget",
        filePath: "tasks/0101-new.md",
        title: "Draft widget",
        status: "todo",
        dependsOn: [],
      },
    ])
    expect(plans[1]).toMatchObject({
      title: "Add widget",
      status: "in_progress",
      progress: "0/1 tasks",
      scope: "# Plan\nBuild the widget.\n",
      execution: "running",
      tasks: [
        {
          id: "widget",
          filePath: "tasks/0101-widget.md",
          title: "Build widget",
          status: "in_progress",
          stage: "develop",
          dependsOn: [],
        },
      ],
      files: [
        { path: "PLAN.md", content: "# Plan\nBuild the widget.\n" },
        {
          path: "STATUS.md",
          content:
            "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
        },
        {
          path: "tasks/0101-widget.md",
          content: "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
        },
      ],
    })
    expect(plans[1]?.tasks[0]?.dependsOn).toEqual([])
    expect(Object.hasOwn(plans[1]?.tasks[0] ?? {}, "workstream")).toBe(false)
  }))

const stageCases: [stage: string, status: DashboardTask["status"]][] = [
  ["registered", "todo"],
  ["develop", "in_progress"],
  ["gate", "in_progress"],
  ["review", "in_review"],
  ["land", "in_review"],
  ["done", "done"],
  ["failed", "failed"],
]

test.each(stageCases)("projects checkpoint stage %s over published task status", (stage, status) =>
  withDashboardState("stage", async () => {
    const published = join(root, "docs", "plans", "0001-add-widget")
    await writeDashboardFixtures(
      published,
      join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
      root,
    )
    await writeFile(
      join(published, "tasks", "0101-widget.md"),
      '---\nid: widget\ntitle: Build widget\nstatus: todo\ndepends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n---\n',
    )
    const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.tasks.widget.stage = stage
    await writeFile(path, JSON.stringify(checkpoint))

    const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
    expect(plan?.tasks[0]).toMatchObject({ status, stage })
    expect(plan?.tasks[0]).toEqual({
      id: "widget",
      filePath: "tasks/0101-widget.md",
      title: "Build widget",
      status,
      stage,
      dependsOn: ["known", "unknown", "", "known", " spaced "],
      workstream: " stream ",
    })
    expect(plan?.progress).toBe(`${Number(stage === "done")}/1 tasks`)
  }),
)

test.each(["{broken", '{"tasks":{"widget":{"stage":"unknown"}}}'])(
  "isolates malformed checkpoint %s without hiding other plans",
  (state) =>
    withDashboardState("invalid", async () => {
      await writeDashboardFixtures(
        join(root, "docs", "plans", "0001-add-widget"),
        join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
        root,
      )
      const runDir = join(root, ".makina", "factory", "0001-add-widget")
      await writeFile(join(runDir, "state.json"), state)

      // A live lock keeps the run live: stop stays available and a duplicate start is refused.
      const live = await loadDashboardPlans(root)
      expect(live).toHaveLength(2)
      expect(live[1]).toMatchObject({ execution: "running", progress: "1/2 tasks" })
      expect(live[1]?.checkpointError).toContain("invalid factory checkpoint")

      await rm(join(runDir, "run.lock"))
      const plans = await loadDashboardPlans(root)
      expect(plans).toHaveLength(2)
      expect(plans[0]?.execution).toBe("not started")
      expect(plans[1]).toMatchObject({ execution: "failed", progress: "1/2 tasks" })
      expect(plans[1]?.checkpoint).toBeUndefined()
      expect(plans[1]?.checkpointError).toContain("invalid factory checkpoint")
      expect(plans[1]?.checkpointError).not.toStartWith("Error:")
      expect(plans[1]?.tasks[0]?.status).toBe("in_progress")
    }),
)

async function useDashboardFixtures(): Promise<string> {
  await writeDashboardFixtures(
    join(root, "docs", "plans", "0001-add-widget"),
    join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
    root,
  )
  return join(root, ".makina", "factory", "0001-add-widget")
}

test("judges liveness by the lock owner alone, never by the invoking chat's activity", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ pid: DEAD_PID }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("interrupted")

    await writeFile(lock, JSON.stringify({ pid: process.pid }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("running")
  }))

const TASK_START_MS = 1_000_000
const TASK_SPAN_MS = 90_000
const SMALL_SPAN_MS = 5
const RUN_START_MS = 900_000
const LAST_SAVE_MS = 2_000_000
const TASK_TOKENS: TokenTotals = {
  input: 100,
  output: 20,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
}
const INTEGRATION_TOKENS: TokenTotals = { ...emptyTokens(), output: 7 }

/** Rewrite the fixture run's checkpoint with `edit` applied to its parsed content. */
async function editRunCheckpoint(
  runDir: string,
  edit: (checkpoint: Checkpoint) => void,
): Promise<void> {
  const path = join(runDir, "state.json")
  const checkpoint = (await Bun.file(path).json()) as Checkpoint
  edit(checkpoint)
  await writeFile(path, JSON.stringify(checkpoint))
}

test("projects task and run time and token spend from the checkpoint", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ pid: DEAD_PID }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.startedAt = RUN_START_MS
      checkpoint.updatedAt = LAST_SAVE_MS
      checkpoint.integrationTokens = INTEGRATION_TOKENS
      Object.assign(checkpoint.tasks.widget, {
        startedAt: TASK_START_MS,
        tokens: TASK_TOKENS,
      })
    })
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("interrupted")
    // A run that is not live is timed to its last save, never to the reader's clock.
    expect(plan?.elapsedMs).toBe(LAST_SAVE_MS - RUN_START_MS)
    expect(plan?.tasks[0]).toMatchObject({
      elapsedMs: LAST_SAVE_MS - TASK_START_MS,
      tokens: TASK_TOKENS,
    })
    expect(plan?.tokens).toEqual({
      ...TASK_TOKENS,
      output: TASK_TOKENS.output + INTEGRATION_TOKENS.output,
    })
  }))

test("times a live run to the reader's clock and omits spend nobody reported", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    const before = Date.now()
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.startedAt = before - TASK_SPAN_MS
      Object.assign(checkpoint.tasks.widget, { startedAt: before - TASK_SPAN_MS })
    })
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("running")
    expect(plan?.elapsedMs).toBeGreaterThanOrEqual(TASK_SPAN_MS)
    expect(plan?.tasks[0]?.elapsedMs).toBeGreaterThanOrEqual(TASK_SPAN_MS)
    expect(plan?.tokens).toBeUndefined()
    expect(plan?.tasks[0]?.tokens).toBeUndefined()
  }))

describe("task timing", () => {
  const base = {
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    worktree: "",
    branch: "",
  }

  test("a settled task is timed from start to finish; an unsettled one to the clock end", () => {
    const state = { ...base, startedAt: TASK_START_MS }
    expect(
      taskElapsedMs(
        { ...state, stage: "done", finishedAt: TASK_START_MS + TASK_SPAN_MS },
        LAST_SAVE_MS,
      ),
    ).toBe(TASK_SPAN_MS)
    expect(taskElapsedMs({ ...state, stage: "review" }, TASK_START_MS + SMALL_SPAN_MS)).toBe(
      SMALL_SPAN_MS,
    )
  })

  test("has no time before the task started or for a settled task that never recorded its finish", () => {
    expect(taskElapsedMs({ ...base, stage: "develop" }, LAST_SAVE_MS)).toBeUndefined()
    expect(
      taskElapsedMs({ ...base, stage: "done", startedAt: TASK_START_MS }, LAST_SAVE_MS),
    ).toBeUndefined()
    expect(
      taskElapsedMs({ ...base, stage: "failed", startedAt: TASK_START_MS }, LAST_SAVE_MS),
    ).toBeUndefined()
  })

  test("never reports a negative span from a clock that moved back", () => {
    expect(
      taskElapsedMs({ ...base, stage: "develop", startedAt: LAST_SAVE_MS }, TASK_START_MS),
    ).toBe(0)
    expect(runElapsedMs({ startedAt: LAST_SAVE_MS }, TASK_START_MS)).toBe(0)
  })

  test("run tokens sum tasks and integration, and are absent while nothing was spent", () => {
    expect(runTokens({ tasks: {}, integrationTokens: undefined })).toBeUndefined()
    expect(
      runTokens({
        tasks: {
          a: { ...base, stage: "done", tokens: TASK_TOKENS },
          b: { ...base, stage: "done" },
        },
        integrationTokens: INTEGRATION_TOKENS,
      }),
    ).toEqual({ ...TASK_TOKENS, output: TASK_TOKENS.output + INTEGRATION_TOKENS.output })
  })
})

test("reports an unverifiable lock owner with its cause instead of a dead run", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ owner: "unknown" }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("lock unverified")
    expect(plan?.lockError).toContain("cannot determine owner")
  }))

test("shows a pending stop marker as stop requested while the lock is live", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    await writeFile(join(runDir, "stop.requested"), "stop\n")
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("stop requested")
  }))

test.each([
  ["landed", "complete"],
  ["failed", "failed"],
  ["stopped", "stopped"],
  ["running", "interrupted"],
] as const)("labels a lockless %s checkpoint as %s", (phase, execution) =>
  withDashboardState("lockless", async () => {
    const runDir = await useDashboardFixtures()
    await rm(join(runDir, "run.lock"))
    const path = join(runDir, "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.phase = phase
    await writeFile(path, JSON.stringify(checkpoint))
    expect((await loadDashboardPlans(root))[1]?.execution).toBe(execution)
  }),
)

test("labels a failed run whose automatic repair holds its lock as repairing, and its stop as requested", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    await rm(join(runDir, "run.lock"))
    const path = join(runDir, "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.phase = "failed"
    await writeFile(path, JSON.stringify(checkpoint))
    await writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid }))
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("repairing")
    await writeFile(join(runDir, "stop.requested"), "stop\n")
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("stop requested")
  }))

test("counts progress over runnable packets exactly like the footer", () =>
  withDashboardState("fixture", async () => {
    await useDashboardFixtures()
    const tasks = join(root, "docs", "plans", "0001-add-widget", "tasks")
    await writeFile(
      join(tasks, "0201-gate.md"),
      "---\nid: gate\ntitle: Manual gate\nstatus: todo\ngated: true\n---\n",
    )
    await writeFile(join(tasks, "0301-done.md"), "---\nid: done\ntitle: Done\nstatus: done\n---\n")
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.tasks.find((task) => task.id === "gate")?.gated).toBe(true)
    expect(Object.hasOwn(plan?.tasks.find((task) => task.id === "done") ?? {}, "gated")).toBe(false)
    const footer = taskCompletionCounts(plan?.tasks ?? [], plan?.checkpoint?.tasks ?? {})
    expect(footer).toEqual({ completed: 1, total: 2 })
    expect(plan?.progress).toBe(`${footer.completed}/${footer.total} tasks`)
  }))

test("treats task packets case-insensitively so no packet is invisible", () =>
  withDashboardState("fixture", async () => {
    await useDashboardFixtures()
    await writeFile(
      join(root, "docs", "plans", "0001-add-widget", "tasks", "0201-upper.MD"),
      "---\nid: upper\ntitle: Upper\nstatus: todo\n---\n",
    )
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.tasks.map((task) => [task.id, task.filePath])).toEqual([
      ["widget", "tasks/0101-widget.md"],
      ["upper", "tasks/0201-upper.MD"],
    ])
  }))

/** No permission bits: reading fails with EACCES for any non-root owner. */
const NO_ACCESS_MODE = 0o000
/** Restores a directory's owner access so fixture cleanup can remove it. */
const DIRECTORY_MODE = 0o755
/** Restores a file's owner read access. */
const FILE_MODE = 0o644
/** Root bypasses permission bits, so EACCES fixtures cannot fail as root. */
const RUNS_AS_ROOT = process.getuid?.() === 0

/** Seed a published plan with readable and soon-unreadable documents, a nested directory and a packet. */
async function seedPermissionPlan(): Promise<string> {
  const partial = join(root, "docs", "plans", "0001-partial")
  await mkdir(join(partial, "tasks"), { recursive: true })
  await mkdir(join(partial, "notes"))
  await writeFile(join(partial, "PLAN.md"), "# Scope")
  await writeFile(join(partial, "STATUS.md"), "# Partial\n")
  await writeFile(join(partial, "notes", "x.md"), "hidden")
  await writeFile(join(partial, "tasks", "0101-a.md"), "---\nid: a\n---\n")
  return partial
}

/** Run `body` with every path unreadable, restoring access afterwards so cleanup can remove it. */
async function withoutAccess(paths: string[], body: () => Promise<void>): Promise<void> {
  await Promise.all(paths.map((path) => chmod(path, NO_ACCESS_MODE)))
  try {
    await body()
  } finally {
    await Promise.all(
      paths.map((path) => {
        let choice: 420 | 493
        if (path.endsWith(".md")) {
          choice = FILE_MODE
        } else {
          choice = DIRECTORY_MODE
        }
        return chmod(path, choice).catch(() => undefined)
      }),
    )
  }
}

// Root bypasses permission bits, so the EACCES fixtures only run as a regular user.
describe.skipIf(RUNS_AS_ROOT)("permission-denied plan files", () => {
  test("unreadable plan directories and documents are named, never shown as empty", () =>
    withDashboardState("fixture", async () => {
      const partial = await seedPermissionPlan()
      const sealed = join(root, "docs", "plans", "0002-sealed")
      await mkdir(sealed)
      await writeFile(join(sealed, "PLAN.md"), "# Sealed")
      const locked = ["STATUS.md", "tasks/0101-a.md", "notes"].map((path) => join(partial, path))
      await withoutAccess([...locked, sealed], async () => {
        const plans = new Map((await loadDashboardPlans(root)).map((plan) => [plan.slug, plan]))
        const first = plans.get("0001-partial")
        expect(first?.files.map((file) => [file.path, file.unreadable !== undefined])).toEqual([
          ["PLAN.md", false],
          ["STATUS.md", true],
          ["tasks/0101-a.md", true],
        ])
        expect(first?.files.find((file) => file.path === "STATUS.md")?.unreadable).toContain(
          "EACCES",
        )
        // The status is judged from that same failed read, never a second read of STATUS.md.
        expect(first?.status).toStartWith("unreadable (EACCES")
        expect(first?.readError).toStartWith("plan files unreadable: ")
        for (const path of ["notes: ", "STATUS.md: ", "tasks/0101-a.md: "]) {
          expect(first?.readError).toContain(path)
        }
        expect(first?.tasks.map((task) => [task.id, task.status])).toEqual([["0101-a", "unknown"]])
        // A read failure never masquerades as a checkpoint failure or a run state.
        expect(first?.checkpointError).toBeUndefined()
        expect(first?.execution).toBe("not started")
        const second = plans.get("0002-sealed")
        expect(second?.files).toEqual([])
        expect(second?.readError).toStartWith("plan files unreadable: .: ")
        expect(second?.readError).toContain("EACCES")
        expect(second?.execution).toBe("not started")
      })
    }))

  test("footer packet reads name unreadable packets and directories; absence stays silent", () =>
    withDashboardState("fixture", async () => {
      const partial = await seedPermissionPlan()
      await withoutAccess([join(partial, "tasks", "0101-a.md")], async () => {
        const packets = await readPlanTasks(partial)
        expect(packets.tasks.map((task) => task.filePath)).toEqual(["tasks/0101-a.md"])
        expect(packets.readError).toStartWith("plan files unreadable: tasks/0101-a.md: ")
      })
      await withoutAccess([join(partial, "tasks")], async () => {
        const packets = await readPlanTasks(partial)
        expect(packets.tasks).toEqual([])
        expect(packets.readError).toStartWith("plan files unreadable: tasks: ")
      })
      expect(await readPlanTasks(join(root, "missing"))).toEqual({ tasks: [] })
    }))
})

test("reads packets only from the exact tasks directory, like the footer", () =>
  withDashboardState("fixture", async () => {
    await useDashboardFixtures()
    const planDir = join(root, "docs", "plans", "0001-add-widget")
    await mkdir(join(planDir, "Tasks"), { recursive: true })
    await writeFile(
      join(planDir, "Tasks", "0301-mixed.md"),
      "---\nid: mixed\ntitle: Mixed\nstatus: todo\n---\n",
    )
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.tasks.map((task) => task.id)).toEqual(["widget"])
    expect(plan?.files.map((file) => file.path)).toContain("Tasks/0301-mixed.md")
    expect((await readPlanTasks(planDir)).tasks.map((task) => task.id)).toEqual(["widget"])
  }))

test("compares polled snapshots structurally", () =>
  withDashboardState("fixture", async () => {
    const runDir = await useDashboardFixtures()
    // A live run's elapsed time advances between polls; a settled run's polls are identical.
    await writeFile(join(runDir, "run.lock"), JSON.stringify({ pid: DEAD_PID }))
    await utimes(join(runDir, "run.lock"), STALE_LOCK_TIME, STALE_LOCK_TIME)
    const first = await loadDashboardPlans(root)
    const second = await loadDashboardPlans(root)
    expect(second).not.toBe(first)
    expect(sameDashboardPlans(first, second)).toBe(true)
    const changed: DashboardPlan[] = [{ ...(second[0] as DashboardPlan), title: "Changed" }]
    expect(sameDashboardPlans(second, [...changed, ...second.slice(1)])).toBe(false)
  }))

test("shows a stopping checkpoint as stop requested while its lock is live", () =>
  withDashboardState("stopping", async () => {
    await writeDashboardFixtures(
      join(root, "docs", "plans", "0001-add-widget"),
      join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
      root,
    )
    const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.phase = "stopping"
    await writeFile(path, JSON.stringify(checkpoint))
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("stop requested")
  }))

test("preserves previously published completion when a checkpoint task is only registered", () =>
  withDashboardState("completed", async () => {
    const published = join(root, "docs", "plans", "0001-add-widget")
    await writeDashboardFixtures(
      published,
      join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
      root,
    )
    await writeFile(
      join(published, "tasks", "0101-widget.md"),
      '---\nid: widget\ntitle: Build widget\nstatus: done\ndepends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n---\n',
    )
    const path = join(root, ".makina", "factory", "0001-add-widget", "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.tasks.widget.stage = "registered"
    await writeFile(path, JSON.stringify(checkpoint))

    const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
    expect(plan?.tasks[0]).toMatchObject({ status: "done", stage: "registered" })
    expect(plan?.tasks[0]).toEqual({
      id: "widget",
      filePath: "tasks/0101-widget.md",
      title: "Build widget",
      status: "done",
      stage: "registered",
      dependsOn: ["known", "unknown", "", "known", " spaced "],
      workstream: " stream ",
    })
    expect(plan?.progress).toBe("1/1 tasks")
  }))

const projectionCases: Array<{
  name: string
  metadata: string
  expected: { dependsOn: string[]; workstream?: string }
}> = [
  {
    name: "raw dependency strings and workstream",
    metadata: 'depends_on: ["known", "unknown", "", "known", " spaced "]\nworkstream: " stream "\n',
    expected: {
      dependsOn: ["known", "unknown", "", "known", " spaced "],
      workstream: " stream ",
    },
  },
  { name: "missing metadata", metadata: "", expected: { dependsOn: [] } },
  {
    name: "plain-string dependencies and numeric workstream",
    metadata: 'depends_on: "known"\nworkstream: 12\n',
    expected: { dependsOn: [] },
  },
  {
    name: "null dependencies and object workstream",
    metadata: 'depends_on: null\nworkstream: {name: "stream"}\n',
    expected: { dependsOn: [] },
  },
  {
    name: "mixed dependency types and empty workstream",
    metadata: 'depends_on: ["known", 12, "", true, "known", false, " spaced "]\nworkstream: ""\n',
    expected: { dependsOn: ["known", "", "known", " spaced "], workstream: "" },
  },
  {
    name: "whitespace-only workstream",
    metadata: 'workstream: "   "\n',
    expected: { dependsOn: [], workstream: "   " },
  },
]

test.each(projectionCases)("tolerantly projects $name", ({ metadata, expected }) =>
  withDashboardState("metadata", async () => {
    const tasks = join(root, "docs", "plans", "0001-metadata", "tasks")
    await mkdir(tasks, { recursive: true })
    await writeFile(
      join(tasks, "0201-subject.md"),
      `---\nid: "subject"\ntitle: "Subject"\nstatus: todo\n${metadata}---\n`,
    )
    await writeFile(
      join(tasks, "0101-known.md"),
      '---\nid: "known"\ntitle: "Known"\nstatus: done\n---\n',
    )

    const plans = await loadDashboardPlans(root)
    expect(plans).toHaveLength(1)
    expect(plans[0]?.tasks).toEqual([
      {
        id: "known",
        filePath: "tasks/0101-known.md",
        title: "Known",
        status: "done",
        dependsOn: [],
      },
      {
        id: "subject",
        filePath: "tasks/0201-subject.md",
        title: "Subject",
        status: "todo",
        ...expected,
      },
    ])
    expect(Object.hasOwn(plans[0]?.tasks[0] ?? {}, "workstream")).toBe(false)
    expect(Object.hasOwn(plans[0]?.tasks[1] ?? {}, "workstream")).toBe(
      Object.hasOwn(expected, "workstream"),
    )
  }),
)

const packets: [string, string][] = [
  [
    "0601-duplicate.md",
    '---\nid: "duplicate"\ntitle: "Second duplicate"\nstatus: in_review\ndepends_on: ["unknown", ""]\nworkstream: " second "\n---\n',
  ],
  ["0301-legacy.md", '---\nid: "legacy"\nstatus: planned\n---\n'],
  ["0101-malformed.md", '---\nid: [broken\ntitle: "Unusable"\n---\n'],
  [
    "0501-duplicate.md",
    [
      "---",
      'id: "duplicate"',
      'title: "First duplicate"',
      "status: todo",
      'depends_on: ["legacy", "legacy"]',
      'workstream: "first"',
      "---",
      "",
    ].join("\n"),
  ],
  ["0401-invalid.md", '---\nid: 12\ntitle: false\nstatus: "unsupported"\n---\n'],
  ["0201-missing.md", "# Historical packet without frontmatter\n"],
]

test("keeps malformed, historical, and duplicate-id packets in filename order", () =>
  withDashboardState("packets", async () => {
    const tasks = join(root, "docs", "plans", "0001-packets", "tasks")
    await mkdir(tasks, { recursive: true })
    await Promise.all(packets.map(([file, content]) => writeFile(join(tasks, file), content)))

    const plans = await loadDashboardPlans(root)
    expect(plans).toHaveLength(1)
    expect(plans[0]?.tasks).toEqual([
      {
        id: "0101-malformed",
        filePath: "tasks/0101-malformed.md",
        title: "0101-malformed.md",
        status: "unknown",
        dependsOn: [],
      },
      {
        id: "0201-missing",
        filePath: "tasks/0201-missing.md",
        title: "0201-missing.md",
        status: "unknown",
        dependsOn: [],
      },
      {
        id: "legacy",
        filePath: "tasks/0301-legacy.md",
        title: "0301-legacy.md",
        status: "todo",
        dependsOn: [],
      },
      {
        id: "0401-invalid",
        filePath: "tasks/0401-invalid.md",
        title: "0401-invalid.md",
        status: "unknown",
        dependsOn: [],
      },
      {
        id: "duplicate",
        title: "First duplicate",
        filePath: "tasks/0501-duplicate.md",
        status: "todo",
        dependsOn: ["legacy", "legacy"],
        workstream: "first",
      },
      {
        id: "duplicate",
        title: "Second duplicate",
        filePath: "tasks/0601-duplicate.md",
        status: "in_review",
        dependsOn: ["unknown", ""],
        workstream: " second ",
      },
    ])
    for (const task of plans[0]?.tasks ?? []) {
      if (task.id !== "duplicate") {
        expect(Object.hasOwn(task, "workstream")).toBe(false)
      }
    }
  }))

test("an empty frontmatter block falls back to the packet filename", () =>
  withDashboardState("empty", async () => {
    const tasks = join(root, "docs", "plans", "0001-empty", "tasks")
    await mkdir(tasks, { recursive: true })
    await writeFile(join(tasks, "0101-empty.md"), "---\n---\n# Requirements\n\n---\nid: ruled\n")
    const plans = await loadDashboardPlans(root)
    expect(plans[0]?.tasks).toEqual([
      {
        id: "0101-empty",
        filePath: "tasks/0101-empty.md",
        title: "0101-empty.md",
        status: "unknown",
        dependsOn: [],
      },
    ])
  }))

test("orders task packets by code units, independently of the host locale", () =>
  withDashboardState("order", async () => {
    const tasks = join(root, "tasks")
    await mkdir(tasks, { recursive: true })
    await writeFile(join(tasks, "task-a.md"), "---\nid: lower\n---\n")
    await writeFile(join(tasks, "Task-B.md"), "---\nid: upper\n---\n")
    // Locale collation would put `task-a.md` first; code units put uppercase `T` first.
    expect((await readPlanTasks(root)).tasks.map((task) => task.filePath)).toEqual([
      "tasks/Task-B.md",
      "tasks/task-a.md",
    ])
  }))

test("the dashboard, footer and tree agree that a bare `tasks/.md` is a task packet", () =>
  withDashboardState("bare", async () => {
    const planDir = join(root, "docs", "plans", "0001-bare")
    await mkdir(join(planDir, "tasks", "notes"), { recursive: true })
    await writeFile(join(planDir, "tasks", ".md"), "---\nid: bare\n---\n")
    await writeFile(join(planDir, "tasks", "notes", "nested.md"), "---\nid: nested\n---\n")
    const [plan] = await loadDashboardPlans(root)
    expect(plan?.tasks.map((task) => task.filePath)).toEqual(["tasks/.md"])
    expect((await readPlanTasks(planDir)).tasks.map((task) => task.filePath)).toEqual(["tasks/.md"])
    expect(isTaskPacketPath("tasks/.md")).toBe(true)
    expect(isTaskPacketPath("tasks/notes/nested.md")).toBe(false)
    expect(isTaskPacketPath("Tasks/a.md")).toBe(false)
    expect(plan?.files.map((file) => file.path)).toEqual(["tasks/.md", "tasks/notes/nested.md"])
  }))

test("requests a safe stop only when a run lock exists", () =>
  withDashboardState("stop", async () => {
    await expect(requestStop(root, "0001-plan", "dashboard")).rejects.toThrow(
      "no active Makina run",
    )
    const runDir = join(root, ".makina", "factory", "0001-plan")
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, "run.lock"), "active\n")
    await requestStop(root, "0001-plan", "dashboard")
    expect(await Bun.file(join(runDir, "stop.requested")).exists()).toBe(true)
  }))

test("resolves TUI locations to the checkout root and keeps other directories", () =>
  withDashboardState("root", async () => {
    const nested = join(root, "repo", "packages", "app")
    await mkdir(nested, { recursive: true })
    await gitOk(join(root, "repo"), ["init", "-q", "-b", "main"])
    expect(await checkoutRoot(nested)).toBe(
      await gitOk(nested, ["rev-parse", "--show-toplevel"]).then((out) => out.trim()),
    )
    expect(await checkoutRoot(nested)).toEndWith(join("repo"))
    const outside = join(root, "outside")
    await mkdir(outside)
    expect(await checkoutRoot(outside)).toBe(outside)
  }))

test("a run's reason prefers the lock error, then stop, failure and checkpoint-read causes", () => {
  const both = { stopReason: "stopped by user", failureReason: "gate failed" }
  expect(runReason("lock unreadable", both, "checkpoint unreadable")).toBe("lock unreadable")
  expect(runReason(undefined, both, "checkpoint unreadable")).toBe("stopped by user")
  expect(runReason(undefined, { failureReason: "gate failed" }, "checkpoint unreadable")).toBe(
    "gate failed",
  )
  expect(runReason(undefined, {}, "checkpoint unreadable")).toBe("checkpoint unreadable")
  expect(runReason(undefined, undefined, "checkpoint unreadable")).toBe("checkpoint unreadable")
  expect(runReason(undefined, undefined)).toBeUndefined()
})

/** A dashboard plan with the given execution state and no staged proposal, for the refusal tests. */
function refusalPlan(
  execution: DashboardPlan["execution"],
  overrides: Partial<DashboardPlan> = {},
): DashboardPlan {
  return {
    slug: "refusal-plan",
    tasks: [],
    title: "refusal-plan",
    status: "planned",
    progress: "ready",
    outcome: "—",
    scope: "Scope",
    staged: false,
    execution,
    files: [],
    ...overrides,
  }
}

test("a dashboard run is refused with the reason for each state that cannot start one", () => {
  expect(runRefusal(refusalPlan("not started"))).toBeUndefined()
  expect(runRefusal(refusalPlan("lock unverified", { lockError: "owner pid unknown" }))).toEqual({
    title: "Run lock unverified",
    message: "refusal-plan cannot start: owner pid unknown",
  })
  expect(runRefusal(refusalPlan("stop requested"))).toEqual({
    message: "refusal-plan is stopping; wait for the stop to finish.",
  })
  expect(runRefusal(refusalPlan("running"))).toEqual({
    message: "refusal-plan is already running.",
  })
  expect(runRefusal(refusalPlan("complete"))).toEqual({
    title: "Nothing to run",
    message: "refusal-plan has already landed.",
  })
})

test("a staged proposal names the exact approval command, or why its record cannot run", () => {
  const staged = (overrides: Partial<DashboardPlan>) =>
    runRefusal(refusalPlan("not started", { staged: true, ...overrides }))
  expect(staged({ planningBranch: "plans/math" })).toEqual({
    title: "Proposal not runnable",
    message: `Pending approval: run /${APPROVE_COMMAND_NAME} plans/math`,
  })
  expect(staged({ checkpointError: "checkpoint is malformed" })).toEqual({
    title: "Proposal not runnable",
    message: "Not runnable: checkpoint is malformed",
  })
  expect(staged({})).toEqual({
    title: "Proposal not runnable",
    message: `Legacy draft pending approval: run /${APPROVE_COMMAND_NAME} legacy/refusal-plan`,
  })
})

test("only a live, repairing or unverified run offers a stop", () => {
  expect(canRequestStop(undefined)).toBe(false)
  expect(canRequestStop(refusalPlan("running"))).toBe(true)
  expect(canRequestStop(refusalPlan("repairing"))).toBe(true)
  expect(canRequestStop(refusalPlan("lock unverified"))).toBe(true)
  expect(canRequestStop(refusalPlan("complete"))).toBe(false)
})
