import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { loadDashboardPlans } from "../src/dashboard.ts"
import { offeredForImplementation } from "../src/dashboardRun.ts"
import type { DashboardTask, RunStateLabel } from "../src/dashboardTypes.ts"
import { planDirPath, planStatusPath } from "../src/planPaths.ts"
import { repoKey } from "../src/stateHome.ts"
import { MAX_PLAN_RECORD_BYTES } from "../src/status.ts"
import {
  editRunCheckpoint,
  useDashboardFixtures,
  withDashboardState,
  writeDashboardFixtures,
} from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { BOARD_HEADER } from "./statusHarness.ts"

const scratch = scratchDirectories("makina-dashboard-")

afterEach(() => {
  mock.restore()
})

test("an oversized status cannot be scheduled or shown as readable, and shortening it releases the plan", () =>
  withDashboardState(scratch, "large-status", async ({ root }) => {
    const dir = planDirPath(root, "0001-example")
    await mkdir(dir, { recursive: true })
    const path = planStatusPath(dir)
    const exact = "---\nstatus: todo\n---\n".padEnd(MAX_PLAN_RECORD_BYTES)
    const oversized = `${exact}x`
    await writeFile(path, oversized)
    const views = await Promise.all([
      loadDashboardPlans(root, "schedule"),
      loadDashboardPlans(root),
    ])
    for (const [plan] of views) {
      expect(plan.readError).toBe(`STATUS.md exceeds ${MAX_PLAN_RECORD_BYTES} bytes`)
      expect(offeredForImplementation(plan)).toBe(false)
      expect(plan.files[0]?.content).toBe("")
    }
    expect(await readFile(path, "utf8")).toBe(oversized)
    await writeFile(path, exact)
    const [plan] = await loadDashboardPlans(root, "schedule")
    expect(plan.status).toBe("todo")
    expect(offeredForImplementation(plan)).toBe(true)
  }))

test("plan status follows the frontmatter the dependency gate reads, not a stale bullet", () =>
  withDashboardState(scratch, "status", async ({ root }) => {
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

test("a published plan whose depends_on is unfinished names what blocks it, as admission would", () =>
  withDashboardState(scratch, "blocked", async ({ root, stateBase }) => {
    const plan = async (directory: string, planText: string, statusText: string) => {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, "PLAN.md"), planText)
      await writeFile(join(directory, "STATUS.md"), statusText)
    }
    const plans = join(root, "docs", "plans")
    const dependent = "---\nobjective: Use it.\ndepends_on: [0001-base]\n---\n# Plan\n"
    await plan(join(plans, "0001-base"), "---\nobjective: Base.\n---\n", "---\nstatus: todo\n---\n")
    await plan(join(plans, "0002-user"), dependent, "---\nstatus: todo\n---\n")
    await plan(join(plans, "0003-free"), "---\nobjective: Free.\n---\n", "---\nstatus: todo\n---\n")
    await plan(
      join(stateBase, "drafts", repoKey(root), "0011-draft"),
      dependent,
      "---\nstatus: todo\n---\n",
    )
    const blockers = async () =>
      (await loadDashboardPlans(root)).map((entry) => [entry.slug, entry.dependencyBlockers])
    expect(await blockers()).toEqual([
      ["0011-draft", undefined],
      ["0003-free", undefined],
      ["0002-user", ["0001-base has no completion record in docs/plans/STATUS.md"]],
      ["0001-base", undefined],
    ])
    await writeFile(join(plans, "0001-base", "STATUS.md"), "---\nstatus: completed\n---\n")
    await writeFile(
      join(plans, "STATUS.md"),
      `# Plans\n\n${BOARD_HEADER}| 0001 | Base | ✅ Complete | 1/1 | ok | [status](0001-base/STATUS.md) |\n`,
    )
    expect((await blockers()).find(([slug]) => slug === "0002-user")).toEqual([
      "0002-user",
      undefined,
    ])
  }))

test("lists published and staged plans with task and execution status", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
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
  withDashboardState(scratch, "stage", async ({ root, stateBase }) => {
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

const idleRuns: [
  label: string,
  execution: RunStateLabel,
  hold: (runDir: string) => Promise<void>,
][] = [
  [
    "an automatic repair",
    "repairing",
    (runDir) => writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid })),
  ],
  [
    "a start being admitted",
    "starting",
    (runDir) => writeFile(join(runDir, "admission.lock"), JSON.stringify({ pid: process.pid })),
  ],
  ["a stopped run", "stopped", () => Promise.resolve()],
]

test.each(idleRuns)(
  "keeps a task's saved in-flight stage from showing as running during %s",
  (_label, execution, hold) =>
    withDashboardState(scratch, "idle-run", async ({ root, stateBase }) => {
      const runDir = await useDashboardFixtures(root, stateBase)
      await rm(join(runDir, "run.lock"))
      await writeFile(
        join(root, "docs", "plans", "0001-add-widget", "tasks", "0101-widget.md"),
        "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
      )
      await editRunCheckpoint(runDir, (checkpoint) => {
        checkpoint.phase = "stopped"
        const task = checkpoint.tasks.widget
        if (task) {
          task.stage = "gate"
        }
      })
      await hold(runDir)

      const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
      expect(plan?.execution).toBe(execution)
      expect(plan?.tasks[0]).toMatchObject({ status: "todo", stage: "gate" })
    }),
)

test.each([
  ["done", "done"],
  ["failed", "failed"],
] as const)("still shows a %s task as %s once its run is no longer working", (stage, status) =>
  withDashboardState(scratch, "idle-settled", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.phase = "stopped"
      const task = checkpoint.tasks.widget
      if (task) {
        task.stage = stage
      }
    })
    const plan = (await loadDashboardPlans(root)).find((value) => !value.staged)
    expect(plan?.execution).toBe("stopped")
    expect(plan?.tasks[0]).toMatchObject({ status, stage })
  }),
)

test.each(["{broken", '{"tasks":{"widget":{"stage":"unknown"}}}'])(
  "isolates malformed checkpoint %s without hiding other plans",
  (state) =>
    withDashboardState(scratch, "invalid", async ({ root, stateBase }) => {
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
      expect(live[1]?.checkpointError).toBe("the checkpoint is invalid")

      await rm(join(runDir, "run.lock"))
      const plans = await loadDashboardPlans(root)
      expect(plans).toHaveLength(2)
      expect(plans[0]?.execution).toBe("not started")
      expect(plans[1]).toMatchObject({ execution: "unreadable", progress: "1/2 tasks" })
      expect(plans[1]?.checkpoint).toBeUndefined()
      expect(plans[1]?.checkpointError).toBe("the checkpoint is invalid")
      expect(plans[1]?.checkpointError).not.toStartWith("Error:")
      expect(plans[1]?.tasks[0]?.status).toBe("in_progress")
    }),
)
