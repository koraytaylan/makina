import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { readPendingPlanningRecords } from "../src/dashboardPlanning.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { gitOk } from "../src/git.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { planningDirectory } from "../src/planningRecordRead.ts"
import { savePlanningRecord } from "../src/planningRecords.ts"
import { repoKey } from "../src/stateHome.ts"
import { linkedCheckoutFixture, withDashboardState } from "./dashboardFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-")
const gitRepositoryModule = await import("../src/gitRepository.ts")
const gitWorktreeModule = await import("../src/gitWorktree.ts")

afterEach(() => {
  mock.restore()
})

test("dashboard reviews only pending batch plans and hides approved branch copies", () =>
  withDashboardState(scratch, "fixture", async ({ root }) => {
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
      planningAuthoring: true,
      status: "Unreviewed",
      execution: "not started",
      scope: "# Pending scope",
      files: [
        { path: "PLAN.md", content: "# Pending scope" },
        { path: "ARCHITECTURE.md", content: "# Pending architecture" },
        { path: "tasks/0101-review.md", content: "# Pending task" },
      ],
    })
    const reviewed = (await gitOk(batch.directory, ["rev-parse", "HEAD"])).trim()
    await savePlanningRecord({ ...batch, readyOid: reviewed })
    expect((await loadDashboardPlans(root))[0]).toMatchObject({
      planningBranch: batch.branch,
      status: "Pending approval",
    })
    expect((await loadDashboardPlans(root))[0]?.planningAuthoring).toBeUndefined()
    // A branch that is no longer on its reviewed commit cannot be approved until it is reviewed.
    await savePlanningRecord({ ...batch, readyOid: "0".repeat(reviewed.length) })
    expect((await loadDashboardPlans(root))[0]).toMatchObject({
      planningBranch: batch.branch,
      planningAuthoring: true,
      planningChanged: true,
      status: "Changed since review",
    })
    await savePlanningRecord({ ...batch, approvedOid: "approved" })
    expect((await loadDashboardPlans(root)).map((plan) => plan.slug)).toEqual(["0001-inherited"])
  }))

test("isolates invalid planning records and never probes Git for approved batches", () =>
  withDashboardState(scratch, "records", async ({ root }) => {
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
    const probe = spyOn(gitRepositoryModule, "branchExists")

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

test("another project's planning history costs no Git listings until a linked checkout appears", () =>
  withDashboardState(scratch, "idle", async ({ root, stateBase }) => {
    await initTestRepository(root)
    await gitOk(root, ["commit", "--allow-empty", "-qm", "test: seed"])
    await mkdir(planningDirectory(join(stateBase, "unrelated")), { recursive: true })
    const listing = spyOn(gitWorktreeModule, "listWorktrees")
    await Promise.all([loadDashboardPlans(root), loadDashboardPlans(root)])
    await loadDashboardPlans(root)
    expect(listing).not.toHaveBeenCalled()
    const linked = join(stateBase, "linked")
    await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
    await mkdir(planningDirectory(linked), { recursive: true })
    await writeFile(join(planningDirectory(linked), "broken.json"), "{")
    const [plans, concurrent] = await Promise.all([
      readPendingPlanningRecords(root),
      readPendingPlanningRecords(root),
    ])
    expect(plans.invalid).toMatchObject([{ invalidRecord: true }])
    expect(concurrent).toEqual(plans)
    expect(listing).toHaveBeenCalledTimes(1)
    expect(listing).toHaveBeenCalledWith(root)
    await gitOk(root, ["worktree", "remove", linked])
    listing.mockClear()
    expect(await loadDashboardPlans(root)).toEqual([])
    expect(listing).not.toHaveBeenCalled()
  }))

test("shows pending batches from every checkout key, including legacy linked-checkout records", () =>
  withDashboardState(scratch, "linked", async ({ root, stateBase }) => {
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

    const listings = await Promise.all(
      [root, linked].map((checkout) => loadDashboardPlans(checkout)),
    )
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
  withDashboardState(scratch, "unreadable", async ({ root, stateBase }) => {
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
    expect(plans[0]?.checkpointError).toBe(
      "published plans unreadable: a state path is not a directory",
    )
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

test("unlistable planning directories in several checkouts name one plain cause in one entry", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const { bases } = await linkedCheckoutFixture(root, stateBase)
    // A regular file where a directory is expected fails with ENOTDIR, never ENOENT.
    await Promise.all(bases.map((base) => writeFile(base, "not a directory")))
    const plans = await loadDashboardPlans(root)
    const unreadable = plans.filter((plan) => plan.slug === "plans/planning-records")
    expect(unreadable).toHaveLength(1)
    // Identical plain causes merge into one, and no state path is shown.
    expect(unreadable[0]?.checkpointError).toBe(
      "planning records unreadable: a state path is not a directory",
    )
    for (const base of bases) {
      expect(unreadable[0]?.checkpointError).not.toContain(base)
    }
  }))

test("a failed worktree listing still shows shared-identity batches beside its cause", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    await linkedCheckoutFixture(root, stateBase)
    const linked = join(stateBase, "linked")
    const batch = await createPlanningBranch(root, "shared", "main", [
      { slug: "shared-plan", objective: "Keyed by repository", dependsOn: [] },
    ])
    spyOn(gitWorktreeModule, "listWorktrees").mockRejectedValue(
      new Error("worktree listing failed"),
    )
    const plans = await loadDashboardPlans(linked)
    expect(
      plans.map((plan) => [plan.slug, plan.planningBranch, plan.invalidRecord ?? false]),
    ).toEqual([
      ["plans/planning-records", undefined, true],
      [batch.plans[0]?.slug, batch.branch, false],
    ])
    expect(plans[0]?.checkpointError).toBe(
      `planning records unreadable: ${UNEXPECTED_FAILURE_CAUSE}`,
    )
  }))

test("same-named invalid planning records in two checkouts name both causes in one entry", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const { bases } = await linkedCheckoutFixture(root, stateBase)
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
