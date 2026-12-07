/** The dependencies a published plan is loaded with: where each plan its depends_on names stands. */
import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { BOARD_HEADER } from "./statusHarness.ts"

const scratch = scratchDirectories("makina-dashboard-dependencies-")

afterEach(() => {
  mock.restore()
})

test("a plan's dependencies are loaded with where each stands: complete, waiting, or missing", () =>
  withDashboardState(scratch, "dependency-states", async ({ root }) => {
    const plans = join(root, "docs", "plans")
    const plan = async (slug: string, planText: string, statusText: string) => {
      await mkdir(join(plans, slug), { recursive: true })
      await writeFile(join(plans, slug, "PLAN.md"), planText)
      await writeFile(join(plans, slug, "STATUS.md"), statusText)
    }
    const user = "---\nobjective: Use.\ndepends_on: [0001-base, 0002-open, 0009-gone]\n---\n"
    await plan("0001-base", "---\nobjective: Base.\n---\n", "---\nstatus: completed\n---\n")
    await plan("0002-open", "---\nobjective: Open.\n---\n", "---\nstatus: todo\n---\n")
    await plan("0003-user", user, "---\nstatus: todo\n---\n")
    await writeFile(
      join(plans, "STATUS.md"),
      `# Plans\n\n${BOARD_HEADER}| 0001 | Base | ✅ Complete | 1/1 | ok | [status](0001-base/STATUS.md) |\n| 0002 | Open | 🟡 Todo | 0/1 | ok | [status](0002-open/STATUS.md) |\n`,
    )
    const loaded = await loadDashboardPlans(root)
    const dependent = loaded.find((entry) => entry.slug === "0003-user")
    expect(dependent?.dependencies?.map(({ dep, state }) => [dep, state])).toEqual([
      ["0001-base", "complete"],
      ["0002-open", "waiting"],
      ["0009-gone", "missing"],
    ])
    // The blockers are exactly the lines of the dependencies that are not complete, missing first.
    expect(dependent?.dependencyBlockers).toEqual([
      "0009-gone: no plan directory at docs/plans/0009-gone",
      "0002-open is 'todo'",
    ])
    expect(loaded.find((entry) => entry.slug === "0001-base")?.dependencies).toBeUndefined()
  }))
