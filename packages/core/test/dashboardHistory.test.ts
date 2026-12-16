import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, slugDir } from "../src/checkpoint.ts"
import { type DashboardPlanPoll, loadDashboardPlansIn } from "../src/dashboard.ts"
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
