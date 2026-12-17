import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { requestStop } from "../src/checkpointStop.ts"
import { APPROVE_COMMAND_NAME, REPAIR_COMMAND_NAME } from "../src/commandText.ts"
import { checkoutRoot } from "../src/dashboard.ts"
import {
  canRequestStop,
  offeredForImplementation,
  runReason,
  runRefusal,
} from "../src/dashboardRun.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { gitOk } from "../src/git.ts"
import { GIT_ENTRY } from "../src/gitDirectoryNames.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-dashboard-")

afterEach(() => {
  mock.restore()
})

test("requests a safe stop only when a run lock exists", () =>
  withDashboardState(scratch, "stop", async ({ root }) => {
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
  withDashboardState(scratch, "root", async ({ root }) => {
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

test("strict checkout discovery keeps plain and internal Git directories but rejects damaged metadata", () =>
  withDashboardState(scratch, "strict-root", async ({ root }) => {
    const repo = join(root, "repo")
    const outside = join(root, "outside")
    const broken = join(root, "broken")
    await Promise.all([
      mkdir(repo),
      mkdir(outside),
      mkdir(join(broken, GIT_ENTRY), { recursive: true }),
    ])
    await gitOk(repo, ["init", "-q", "-b", "main"])
    const options = { strict: true }
    expect(await checkoutRoot(outside, options)).toBe(outside)
    const internal = join(repo, GIT_ENTRY)
    expect(await checkoutRoot(internal, options)).toBe(internal)
    await expect(checkoutRoot(broken, options)).rejects.toThrow("git rev-parse")
    await writeFile(join(internal, "config"), "[unclosed\n")
    await expect(checkoutRoot(repo, options)).rejects.toThrow("git rev-parse")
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

test("a completed plan without a local checkpoint cannot start on either dashboard", () => {
  const plan = refusalPlan("not started", { status: "completed" })
  expect(runRefusal(plan)).toEqual({
    title: "Nothing to run",
    message: "refusal-plan is already marked completed in STATUS.md.",
  })
  expect(offeredForImplementation(plan)).toBe(false)
})

test("a plan its dependencies keep from starting is refused with each blocker, whatever its run state", () => {
  const blockers = ["0001-a: no plan directory at docs/plans/0001-a", "0002-b is 'todo'"]
  const refusal = {
    title: "Blocked by dependencies",
    message: `refusal-plan cannot start yet: ${blockers.join("; ")}`,
  }
  expect(runRefusal(refusalPlan("not started", { dependencyBlockers: blockers }))).toEqual(refusal)
  // A live or landed run still wins: its blockers do not change what a press may do.
  expect(runRefusal(refusalPlan("running", { dependencyBlockers: blockers }))).toEqual({
    message: "refusal-plan is already running.",
  })
  expect(runRefusal(refusalPlan("complete", { dependencyBlockers: blockers }))).toEqual({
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
  expect(staged({ planningBranch: "plans/math", planningAuthoring: true })).toEqual({
    title: "Proposal not runnable",
    message: `Unreviewed: planning branch plans/math has no independent review yet, so it cannot be approved; /${REPAIR_COMMAND_NAME} planning:math/refusal-plan reviews it`,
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
