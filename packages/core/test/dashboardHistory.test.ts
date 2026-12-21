import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rename, utimes, writeFile } from "node:fs/promises"
import { dirname, join, sep } from "node:path"
import { CHECKPOINT_FILE, factoryDir, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { compareCodeUnits } from "../src/compare.ts"
import {
  type DashboardPlanPoll,
  loadDashboardPlans,
  loadDashboardPlansIn,
} from "../src/dashboard.ts"
import {
  PLAN_ROLLUP_RECORD,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  plansDirPath,
  TASK_PACKETS_DIRECTORY,
  taskPacketRelPath,
} from "../src/planPaths.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { board } from "./statusHarness.ts"

const scratch = scratchDirectories("makina-band-history-")
const SLUG = "0001-old"
const LATER = 60_000
const SETTLED = new Date(0)
const SUMMARY_DOCUMENTS = [PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT]
const LONG_SCOPE_CHARACTERS = 40_000
const LONG_SCOPE = "# Scope\n".padEnd(LONG_SCOPE_CHARACTERS, "x")

async function publish(
  root: string,
  slug: string,
  status: string,
  scope = "# Scope",
): Promise<void> {
  const dir = planDirPath(root, slug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, PLAN_SCOPE_DOCUMENT), scope)
  await writeFile(join(dir, PLAN_STATUS_DOCUMENT), `---\nstatus: ${status}\n---\n`)
  await Promise.all(SUMMARY_DOCUMENTS.map((name) => utimes(join(dir, name), SETTLED, SETTLED)))
}

test("interactive polls check both documents per completed plan with one state listing and no file reads", () =>
  withDashboardState(scratch, "interactive", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const slugs = [SLUG, "0002-second", "0003-third"]
    await Promise.all(slugs.map((slug) => publish(root, slug, "completed", LONG_SCOPE)))
    const first = await loadDashboardPlansIn(root, root, { poll })
    const plans = plansDirPath(root)
    const state = factoryDir(root)
    const historyPaths = (calls: readonly (readonly unknown[])[]) =>
      calls
        .map(([path]) => String(path))
        .filter(
          (path) => path === state || path.startsWith(state + sep) || path.startsWith(plans + sep),
        )
    const fs = await import("node:fs/promises")
    const stats = spyOn(fs, "stat")
    const signatures = spyOn(fs, "lstat")
    const listings = spyOn(fs, "readdir")
    const reads = spyOn(fs, "readFile")
    const opens = spyOn(fs, "open")
    try {
      const next = await loadDashboardPlansIn(root, root, { poll })
      const documents = slugs.flatMap((slug) =>
        SUMMARY_DOCUMENTS.map((name) => join(planDirPath(root, slug), name)),
      )
      expect(historyPaths(signatures.mock.calls).sort(compareCodeUnits)).toEqual(documents)
      expect(historyPaths(stats.mock.calls)).toEqual([])
      expect(historyPaths(listings.mock.calls)).toEqual([state])
      expect(historyPaths(reads.mock.calls)).toEqual([])
      expect(historyPaths(opens.mock.calls)).toEqual([])
      expect(next).toHaveLength(slugs.length)
      expect(next.every((plan, index) => plan === first[index])).toBe(true)
    } finally {
      opens.mockRestore()
      reads.mockRestore()
      listings.mockRestore()
      signatures.mockRestore()
      stats.mockRestore()
    }
  }))

test("interactive polls recheck passive history, open task packets and observe a newly live lock", () =>
  withDashboardState(scratch, "interactive-state", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const refresh = (taskDetails?: Set<string>) =>
      loadDashboardPlansIn(root, root, { poll, taskDetails })
    await publish(root, SLUG, "completed")
    await publish(root, "0002-other", "completed")
    const dir = planDirPath(root, SLUG)
    await mkdir(join(dir, TASK_PACKETS_DIRECTORY))
    await writeFile(join(dir, taskPacketRelPath("packet")), "---\nid: packet\n---\n")
    const bandAt = Date.now()
    await loadDashboardPlansIn(root, root, { poll, bandAt })
    await publish(root, SLUG, "completed", "# Changed")
    const [other, changed] = await refresh()
    expect(changed?.scope).toBe("# Changed")
    const opened = await refresh(new Set([SLUG]))
    expect(opened[0]).toBe(other)
    expect(opened[1]?.tasks[0]?.id).toBe("packet")
    expect((await refresh())[1]?.tasks).toEqual([])
    const release = await acquireLock(root, SLUG)
    try {
      const [, live] = await refresh()
      expect(live?.execution).toBe("running")
      expect(live?.tasks[0]?.id).toBe("packet")
    } finally {
      await release()
    }
    expect((await refresh())[1]?.execution).toBe("not started")
  }))

test("an interactive poll reports a failed state listing through the individual plan probes", () =>
  withDashboardState(scratch, "interactive-errors", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const refresh = () => loadDashboardPlansIn(root, root, { poll })
    await publish(root, SLUG, "completed")
    await refresh()
    const state = factoryDir(root)
    await mkdir(dirname(state), { recursive: true })
    await writeFile(state, "broken")
    const [plan] = await refresh()
    expect(plan?.execution).toBe("lock unverified")
    expect(plan?.checkpointError).toBe("a state path is not a directory")
    expect(await readFile(state, "utf8")).toBe("broken")
  }))

test("interactive polls recompute completed plans' dependencies even when their summaries match", () =>
  withDashboardState(scratch, "interactive-dependencies", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const refresh = () => loadDashboardPlansIn(root, root, { poll })
    await publish(root, SLUG, "completed", "---\ndepends_on: [0002-base]\n---\n")
    expect((await refresh())[0]?.dependencies?.[0]?.state).toBe("missing")
    await publish(root, "0002-base", "todo")
    expect((await refresh())[1]?.dependencies?.[0]?.state).toBe("waiting")
  }))

test.each(["interactive", "schedule"])(
  "%s polls reuse completed dependencies and recheck their status, roll-up and directory",
  (mode) =>
    withDashboardState(scratch, "dependency-history", async ({ root }) => {
      const poll: DashboardPlanPoll = {}
      const refresh = () => {
        if (mode === "schedule") {
          return loadDashboardPlans(root, "schedule", poll)
        }
        return loadDashboardPlansIn(root, root, { poll })
      }
      await publish(root, SLUG, "completed")
      const scope = `---\ndepends_on: [${SLUG}]\n---\n${LONG_SCOPE}`
      await publish(root, "0002-next", "completed", scope)
      const row = (status: string) =>
        board(
          root,
          `| 0001 | Old | ${status} | 1/1 | ok | [status](${SLUG}/${PLAN_STATUS_DOCUMENT}) |`,
        )
      await row("✅ Complete")
      const [first, base] = await refresh()
      expect(first?.dependencies).toEqual([{ dep: SLUG, state: "complete" }])
      const fs = await import("node:fs/promises")
      const opens = spyOn(fs, "open")
      try {
        const [next, old] = await refresh()
        expect(next).toBe(first)
        expect(old).toBe(base)
        const paths = opens.mock.calls.map(([path]) => String(path))
        expect(paths.filter((path) => path.startsWith(plansDirPath(root) + sep))).toEqual([
          join(root, PLAN_ROLLUP_RECORD),
        ])
      } finally {
        opens.mockRestore()
      }
      await row("Todo")
      const [blocked] = await refresh()
      expect(blocked?.dependencyBlockers).toEqual([
        `${SLUG} is unaligned: ${PLAN_STATUS_DOCUMENT} says 'completed' but the roll-up row status 'Todo'`,
      ])
      expect(first?.dependencyBlockers).toBeUndefined()
      await row("✅ Complete")
      expect((await refresh())[0]?.dependencyBlockers).toBeUndefined()
      await publish(root, SLUG, "todo")
      expect((await refresh())[0]?.dependencyBlockers).toEqual([
        `${SLUG} is unaligned: ${PLAN_STATUS_DOCUMENT} says 'todo' but the roll-up row status '✅ Complete' reads as 'completed'`,
      ])
      await rename(planDirPath(root, SLUG), join(root, "moved"))
      expect((await refresh())[0]?.dependencies?.[0]?.state).toBe("missing")
    }),
)

test("a passive band judges new dependencies without relying on deferred statuses", () =>
  withDashboardState(scratch, "band-dependencies", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const band = (bandAt: number) => loadDashboardPlansIn(root, root, { poll, bandAt })
    await publish(root, SLUG, "completed")
    await board(
      root,
      `| 0001 | Old | ✅ Complete | 1/1 | ok | [status](${SLUG}/${PLAN_STATUS_DOCUMENT}) |`,
    )
    const [first] = await band(0)
    await publish(root, SLUG, "todo")
    await publish(root, "0002-next", "todo", `---\ndepends_on: [${SLUG}]\n---\n`)
    const [added, deferred] = await band(1)
    expect(deferred).toBe(first)
    expect(added?.dependencies?.[0]?.state).toBe("waiting")
    expect(added?.dependencyBlockers?.[0]).toContain(`${PLAN_STATUS_DOCUMENT} says 'todo'`)
  }))

test("band polls reuse only completed history, reconcile it periodically and bypass it on full reads", () =>
  withDashboardState(scratch, "band", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const band = (bandAt: number) => loadDashboardPlansIn(root, root, { poll, bandAt })
    await publish(root, SLUG, "completed")
    const [initial, concurrent] = await Promise.all([band(0), band(0)])
    expect(initial).toBe(concurrent)
    const [first] = initial
    expect(first?.status).toBe("completed")
    expect((await band(1))[0]).toBe(first)
    await publish(root, SLUG, "todo")
    expect((await loadDashboardPlansIn(root, root, { poll }))[0]?.status).toBe("todo")
    expect((await band(LATER))[0]?.status).toBe("todo")
    await publish(root, SLUG, "completed")
    expect((await band(LATER + 1))[0]?.status).toBe("completed")
    await publish(root, SLUG, "todo")
    expect((await band(LATER * 2))[0]?.status).toBe("todo")
  }))

test("a new checkpoint error and new plans show immediately even during a warm band poll", () =>
  withDashboardState(scratch, "band-state", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    await publish(root, SLUG, "completed")
    await loadDashboardPlansIn(root, root, { poll, bandAt: 0 })
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await writeFile(join(slugDir(root, SLUG), CHECKPOINT_FILE), "broken")
    await publish(root, "0002-new", "todo")
    const plans = await loadDashboardPlansIn(root, root, { poll, bandAt: 1 })
    expect(plans).toHaveLength(2)
    expect(plans.find((plan) => plan.slug === SLUG)?.checkpointError).toBeDefined()
  }))

test("dashboard timer polls reuse only collapsed completed rows until selection or a fresh read", () =>
  withDashboardState(scratch, "timer", async ({ root }) => {
    const active = "0002-current"
    await publish(root, SLUG, "completed")
    await publish(root, active, "todo")
    const taskDetails = new Set([active])
    const initial = await loadDashboardPlans(root, { previous: [], taskDetails, passiveAt: 0 })
    const next = await loadDashboardPlans(root, { previous: initial, taskDetails, passiveAt: 1 })
    expect(next[1]).toBe(initial[1])
    expect(next[0]).not.toBe(initial[0])
    taskDetails.add(SLUG)
    const selected = await loadDashboardPlans(root, { previous: next, taskDetails, passiveAt: 2 })
    expect(selected[1]?.summaryOnly).toBeUndefined()
    taskDetails.delete(SLUG)
    const closed = await loadDashboardPlans(root, { previous: selected, taskDetails, passiveAt: 3 })
    expect(closed[1]?.summaryOnly).toBe(true)
    await publish(root, SLUG, "todo")
    const changed = await loadDashboardPlans(root, { previous: next, taskDetails, passiveAt: 2 })
    expect(changed[1]?.status).toBe("todo")
    expect((await loadDashboardPlans(root, "schedule"))[1]?.status).toBe("todo")
    expect((await loadDashboardPlans(root, { previous: next, taskDetails }))[1]?.status).toBe(
      "todo",
    )
    expect(
      (await loadDashboardPlans(root, { previous: next, taskDetails, passiveAt: LATER }))[1]
        ?.status,
    ).toBe("todo")
  }))

test("scheduling reuses unchanged completed summaries but immediately sees edits, new work and broken checkpoints", () =>
  withDashboardState(scratch, "schedule", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const schedule = () => loadDashboardPlans(root, "schedule", poll)
    await publish(root, SLUG, "completed", LONG_SCOPE)
    const [first] = await schedule()
    expect(first?.status).toBe("completed")
    expect((await schedule())[0]).toBe(first)
    const scope = join(planDirPath(root, SLUG), PLAN_SCOPE_DOCUMENT)
    await writeFile(scope, "# Revised")
    await utimes(scope, SETTLED, SETTLED)
    const [revised] = await schedule()
    expect(revised?.scope).toBe("# Revised")
    expect((await schedule())[0]).toBe(revised)
    const status = join(planDirPath(root, SLUG), PLAN_STATUS_DOCUMENT)
    await writeFile(status, "---\nstatus: todo\n---\n")
    await utimes(status, SETTLED, SETTLED)
    expect((await schedule())[0]?.status).toBe("todo")
    await writeFile(status, "---\nstatus: completed\n---\n")
    await utimes(status, SETTLED, SETTLED)
    expect((await schedule())[0]?.status).toBe("completed")
    await publish(root, "0002-current", "todo")
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await writeFile(join(slugDir(root, SLUG), CHECKPOINT_FILE), "broken")
    const [added, broken] = await schedule()
    expect(added?.slug).toBe("0002-current")
    expect(broken?.checkpointError).toBeDefined()
  }))
