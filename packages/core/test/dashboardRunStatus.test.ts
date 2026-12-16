import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { loadDashboardPlans, sameDashboardPlans } from "../src/dashboard.ts"
import { canRequestStop, runRefusal, taskCompletionCounts } from "../src/dashboardRun.ts"
import { readPlanTasks } from "../src/dashboardTasks.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { repoKey } from "../src/stateHome.ts"
import { FOLDS_CASE } from "./caseFolding.ts"
import {
  DEAD_PID,
  STALE_LOCK_TIME,
  seedPermissionPlan,
  useDashboardFixtures,
  withDashboardState,
  withoutAccess,
  writeDashboardFixtures,
} from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const CACHE_SETTLED_OFFSET_MS = 5000
const scratch = scratchDirectories("makina-dashboard-")

afterEach(() => {
  mock.restore()
})

test("reports an unverifiable lock owner in plain words instead of a dead run", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    const lock = join(runDir, "run.lock")
    await writeFile(lock, JSON.stringify({ owner: "unknown" }))
    await utimes(lock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("lock unverified")
    expect(plan?.lockError).toBe(UNEXPECTED_FAILURE_CAUSE)
  }))

test("shows a pending stop marker as stop requested while the lock is live", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await writeFile(join(runDir, "stop.requested"), "stop\n")
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("stop requested")
  }))

test.each([
  ["landed", "complete"],
  ["failed", "failed"],
  ["stopped", "stopped"],
  ["running", "interrupted"],
] as const)("labels a lockless %s checkpoint as %s", (phase, execution) =>
  withDashboardState(scratch, "lockless", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    const path = join(runDir, "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.phase = phase
    await writeFile(path, JSON.stringify(checkpoint))
    expect((await loadDashboardPlans(root))[1]?.execution).toBe(execution)
  }),
)

test("labels a failed run whose automatic repair holds its lock as repairing, and its stop as requested", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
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

test.each(["stopped", "failed", "landed"] as const)(
  "labels a lockless %s run whose start is being admitted as starting, and a repair under any phase as repairing",
  (phase) =>
    withDashboardState(scratch, `admitting-${phase}`, async ({ root, stateBase }) => {
      const runDir = await useDashboardFixtures(root, stateBase)
      await rm(join(runDir, "run.lock"))
      const path = join(runDir, "state.json")
      const checkpoint = await Bun.file(path).json()
      checkpoint.phase = phase
      await writeFile(path, JSON.stringify(checkpoint))
      await writeFile(join(runDir, "admission.lock"), JSON.stringify({ pid: process.pid }))
      const [, starting] = await loadDashboardPlans(root)
      expect(starting?.execution).toBe("starting")
      expect(canRequestStop(starting)).toBe(true)
      expect(starting && runRefusal(starting)?.message).toContain("is already starting")
      await writeFile(join(runDir, "admission.lock"), JSON.stringify({ pid: DEAD_PID }))
      await writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid }))
      expect((await loadDashboardPlans(root))[1]?.execution).toBe("repairing")
    }),
)

test("counts progress over runnable packets exactly like the footer", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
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
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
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

const RUNS_AS_ROOT = process.getuid?.() === 0

describe.skipIf(RUNS_AS_ROOT)("permission-denied plan files", () => {
  test("unreadable plan directories and documents are named, never shown as empty", () =>
    withDashboardState(scratch, "fixture", async ({ root }) => {
      const partial = await seedPermissionPlan(root)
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
        expect(first?.files.find((file) => file.path === "STATUS.md")?.unreadable).toBe(
          "permission was denied",
        )
        // The status is judged from that same failed read, never a second read of STATUS.md.
        expect(first?.status).toBe("unreadable (permission was denied)")
        expect(first?.readError).toBe("could not read the plan files (permission denied)")
        expect(first?.readError).not.toContain("EACCES")
        expect(first?.tasks.map((task) => [task.id, task.status])).toEqual([["0101-a", "unknown"]])
        // A read failure never masquerades as a checkpoint failure or a run state.
        expect(first?.checkpointError).toBeUndefined()
        expect(first?.execution).toBe("not started")
        const second = plans.get("0002-sealed")
        expect(second?.files).toEqual([])
        expect(second?.readError).toBe("could not read the plan files (permission denied)")
        expect(second?.execution).toBe("not started")
      })
    }))

  test("footer packet reads name unreadable packets and directories; absence stays silent", () =>
    withDashboardState(scratch, "fixture", async ({ root }) => {
      const partial = await seedPermissionPlan(root)
      await withoutAccess([join(partial, "tasks", "0101-a.md")], async () => {
        const packets = await readPlanTasks(partial)
        expect(packets.tasks.map((task) => task.filePath)).toEqual(["tasks/0101-a.md"])
        expect(packets.readError).toBe("could not read the plan files (permission denied)")
      })
      await withoutAccess([join(partial, "tasks")], async () => {
        const packets = await readPlanTasks(partial)
        expect(packets.tasks).toEqual([])
        expect(packets.readError).toBe("could not read the plan files (permission denied)")
      })
      expect(await readPlanTasks(join(root, "missing"))).toEqual({ tasks: [] })
    }))
})

// Where the file system folds case, `Tasks` is the tasks directory itself, and no second one can be made.
describe.skipIf(FOLDS_CASE)("on a file system that tells names apart by case", () => {
  test("reads packets only from the exact tasks directory, like the footer", () =>
    withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
      await useDashboardFixtures(root, stateBase)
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
})

test("compares polled snapshots structurally", () =>
  withDashboardState(scratch, "fixture", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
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
  withDashboardState(scratch, "stopping", async ({ root, stateBase }) => {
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
  withDashboardState(scratch, "completed", async ({ root, stateBase }) => {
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

test("reports an unverifiable pre-run self-repair or admission lock as lock unverified", () =>
  withDashboardState(scratch, "unverified-before-run", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    const selfRepairLock = join(runDir, "self-repair.lock")
    await writeFile(selfRepairLock, JSON.stringify({ owner: "unknown" }))
    // Even if the file clock is ahead, an incomplete lock cannot confirm a live repair.
    const ahead = new Date(Date.now() + CACHE_SETTLED_OFFSET_MS)
    await utimes(selfRepairLock, ahead, ahead)
    expect((await loadDashboardPlans(root))[1]?.execution).toBe("lock unverified")
    await utimes(selfRepairLock, STALE_LOCK_TIME, STALE_LOCK_TIME)
    const [, plan] = await loadDashboardPlans(root)
    expect(plan?.execution).toBe("lock unverified")
    expect(plan?.lockError).toBe(UNEXPECTED_FAILURE_CAUSE)
  }))

test("stat-keyed checkpoint cache and lockless readdir fast-path avoid redundant reads and lock probes", () =>
  withDashboardState(scratch, "cache-fastpath", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    const statePath = join(runDir, "state.json")
    const checkpoint = await Bun.file(statePath).json()
    checkpoint.phase = "stopped"
    await writeFile(statePath, JSON.stringify(checkpoint))
    const settledAt = new Date(Date.now() - CACHE_SETTLED_OFFSET_MS)
    await utimes(statePath, settledAt, settledAt)

    const checkpointModule = await import("../src/checkpoint.ts")
    const checkpointLockModule = await import("../src/checkpointLock.ts")
    const loadSpy = spyOn(
      checkpointModule,
      checkpointModule.loadCheckpoint.name as "loadCheckpoint",
    )
    const lockSpy = spyOn(
      checkpointLockModule,
      checkpointLockModule.runLockIsLive.name as "runLockIsLive",
    )
    const first = await loadDashboardPlans(root)
    const second = await loadDashboardPlans(root)
    expect(first[1]?.execution).toBe("stopped")
    expect(second[1]?.execution).toBe("stopped")
    expect(loadSpy).toHaveBeenCalledTimes(1)
    expect(lockSpy).toHaveBeenCalledTimes(0)
  }))
