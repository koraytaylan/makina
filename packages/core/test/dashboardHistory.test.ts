import { expect, test } from "bun:test"
import { mkdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, slugDir } from "../src/checkpoint.ts"
import {
  type DashboardPlanPoll,
  loadDashboardPlans,
  loadDashboardPlansIn,
} from "../src/dashboard.ts"
import { PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT, planDirPath } from "../src/planPaths.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-band-history-")
const SLUG = "0001-old"
const LATER = 60_000

async function publish(root: string, slug: string, status: string): Promise<void> {
  const dir = planDirPath(root, slug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, PLAN_SCOPE_DOCUMENT), "# Scope")
  await writeFile(join(dir, PLAN_STATUS_DOCUMENT), `---\nstatus: ${status}\n---\n`)
}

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
    const time = new Date(0)
    await utimes(join(planDirPath(root, SLUG), PLAN_SCOPE_DOCUMENT), time, time)
    await utimes(join(planDirPath(root, SLUG), PLAN_STATUS_DOCUMENT), time, time)
    const taskDetails = new Set([active])
    const initial = await loadDashboardPlans(root, { previous: [], taskDetails, passiveAt: 0 })
    const next = await loadDashboardPlans(root, { previous: initial, taskDetails, passiveAt: 1 })
    expect(next[1]).toBe(initial[1])
    expect(next[0]).not.toBe(initial[0])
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
    taskDetails.add(SLUG)
    const selected = await loadDashboardPlans(root, { previous: next, taskDetails, passiveAt: 2 })
    expect(selected[1]?.status).toBe("todo")
    expect(selected[1]?.summaryOnly).toBeUndefined()
  }))

test("scheduling reuses unchanged completed summaries but immediately sees edits, new work and broken checkpoints", () =>
  withDashboardState(scratch, "schedule", async ({ root }) => {
    const poll: DashboardPlanPoll = {}
    const schedule = () => loadDashboardPlans(root, "schedule", poll)
    await publish(root, SLUG, "completed")
    const time = new Date(0)
    await Promise.all(
      [PLAN_SCOPE_DOCUMENT, PLAN_STATUS_DOCUMENT].map((name) =>
        utimes(join(planDirPath(root, SLUG), name), time, time),
      ),
    )
    const [first] = await schedule()
    expect(first?.status).toBe("completed")
    expect((await schedule())[0]).toBe(first)
    const scope = join(planDirPath(root, SLUG), PLAN_SCOPE_DOCUMENT)
    await writeFile(scope, "# Revised")
    await utimes(scope, time, time)
    const [revised] = await schedule()
    expect(revised?.scope).toBe("# Revised")
    expect((await schedule())[0]).toBe(revised)
    const status = join(planDirPath(root, SLUG), PLAN_STATUS_DOCUMENT)
    await writeFile(status, "---\nstatus: todo\n---\n")
    await utimes(status, time, time)
    expect((await schedule())[0]?.status).toBe("todo")
    await writeFile(status, "---\nstatus: completed\n---\n")
    await utimes(status, time, time)
    expect((await schedule())[0]?.status).toBe("completed")
    await publish(root, "0002-current", "todo")
    await mkdir(slugDir(root, SLUG), { recursive: true })
    await writeFile(join(slugDir(root, SLUG), CHECKPOINT_FILE), "broken")
    const [added, broken] = await schedule()
    expect(added?.slug).toBe("0002-current")
    expect(broken?.checkpointError).toBeDefined()
  }))
