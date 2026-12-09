/** The dependencies a published plan is loaded with: where each plan its depends_on names stands. */
import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { offeredForImplementation } from "../src/dashboardRun.ts"
import { NOT_REGULAR_FILE_CODE } from "../src/fsBoundedRead.ts"
import { nextTarget } from "../src/modeRuns.ts"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { BOARD_HEADER } from "./statusHarness.ts"
import { within } from "./timing.ts"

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

test("a dependency whose STATUS.md is a FIFO is one blocking dependency, never a load that hangs", () =>
  withDashboardState(scratch, "fifo-dependency", async ({ root }) => {
    const plans = join(root, "docs", "plans")
    await mkdir(join(plans, "0001-blocked"), { recursive: true })
    await mkdir(join(plans, "0002-dependent"), { recursive: true })
    await writeFile(join(plans, "0002-dependent", "STATUS.md"), "---\nstatus: todo\n---\n")
    await writeFile(
      join(plans, "0002-dependent", "PLAN.md"),
      "---\nobjective: Depend.\ndepends_on: [0001-blocked]\n---\n",
    )
    expect((await sh(join(plans, "0001-blocked"), "mkfifo STATUS.md")).code).toBe(0)
    const loaded = await within(loadDashboardPlans(root), "the dashboard load")
    expect(loaded.find((entry) => entry.slug === "0002-dependent")?.dependencies).toEqual([
      {
        dep: "0001-blocked",
        state: "waiting",
        detail: `0001-blocked has no completion record in ${PLAN_ROLLUP_RECORD}; 0001-blocked/STATUS.md is unreadable (${NOT_REGULAR_FILE_CODE})`,
      },
    ])
  }))

test.each(["[7]", "[0003]", "[null]", "0002-good"])(
  "a plan whose depends_on is %s is listed blocked, and the other plans still load and start",
  (dependsOn) =>
    withDashboardState(scratch, "unreadable-depends-on", async ({ root }) => {
      const plans = join(root, "docs", "plans")
      const plan = async (slug: string, planText: string) => {
        await mkdir(join(plans, slug), { recursive: true })
        await writeFile(join(plans, slug, "PLAN.md"), planText)
        await writeFile(join(plans, slug, "STATUS.md"), "---\nstatus: todo\n---\n")
      }
      await plan("0001-bad", `---\nobjective: Bad.\ndepends_on: ${dependsOn}\n---\n`)
      await plan("0002-good", "---\nobjective: Good.\n---\n")
      const loaded = await loadDashboardPlans(root)
      expect(loaded.map((entry) => entry.slug).toSorted(compareCodeUnits)).toEqual([
        "0001-bad",
        "0002-good",
      ])
      const bad = loaded.find((entry) => entry.slug === "0001-bad")
      expect(bad?.dependencies).toEqual([
        {
          dep: "depends_on",
          state: "unreadable",
          detail: "PLAN.md: depends_on must be a list of plan slugs",
        },
      ])
      expect(bad?.dependencyBlockers).toEqual(["PLAN.md: depends_on must be a list of plan slugs"])
      expect(bad && offeredForImplementation(bad)).toBe(false)
      expect(await nextTarget(root, new Set())).toEqual({ slug: "0002-good", resumed: false })
    }),
)
