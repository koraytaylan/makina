import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { taskPacketRelPath } from "@makina/core/planPaths.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import {
  addPlan,
  disposeDashboardHarness,
  FRAME_WAIT,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  setup,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import {
  checkpointTask,
  FIXTURE_BASE_OID,
  RUN_ELAPSED_MS,
  RUN_TOKENS,
  runServices,
  servePlans,
  settle,
} from "./tuiDashboardHelpers1.tsx"
import { ownedCheckpoint } from "./tuiDashboardHelpers2.tsx"

afterEach(disposeDashboardHarness)

/** The load a poll starts once the stale and fresh reloads have both ended. */
const LATER_LOAD = 3

test("a live run with an unreadable packet names the unreadable record in its sidebar entry", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      status: "S",
      execution: "running",
      readError: "task packets unreadable: tasks/0002-b.md: EACCES",
    })),
  )
  await renderDashboard()
  // The sidebar entry is "<status> · <execution>"; the detail repeats the full label.
  const frame = await waitFrame("S · running · unreadable: task packets")
  expect(frame).toContain("Execution: running · unreadable: task packets unreadable")
})
test("a stopped plan's reason never hides an unreadable plan record", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      execution: "stopped",
      checkpoint: ownedCheckpoint("ses-old"),
      checkpointError: "checkpoint gone",
      readError: "task packets unreadable: tasks/0002-b.md: EACCES",
    })),
  )
  await renderDashboard()
  expect(
    await waitFrame("Execution: stopped · checkpoint gone · unreadable: task packets unreadable"),
  ).toContain("Execution: stopped · checkpoint gone · unreadable: task packets unreadable")
})
test("a live run names every in-flight task, not only the first", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Birch"), packet("c", "Cedar")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      slug: SLUG,
      phase: "running",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {
        a: checkpointTask("done", "a"),
        b: checkpointTask("develop", "b"),
        c: checkpointTask("review", "c"),
      },
    } satisfies Checkpoint),
  )
  await writeFile(join(directory, "run.lock"), "running-session")
  await renderDashboard()
  // The run's elapsed time follows the live label, so only its stable parts are matched.
  const frame = await waitFrame("b (develop), c (review)")
  expect(frame).toContain("Execution: running · ")
  expect(frame).not.toContain("a (done)")
  expect(frame).not.toContain("running · running")
})
test("a live run keeps a checkpoint phase that differs from its execution label", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Birch")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      slug: SLUG,
      phase: "integrating",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {
        a: checkpointTask("done", "a"),
        b: checkpointTask("done", "b"),
      },
    } satisfies Checkpoint),
  )
  await writeFile(join(directory, "run.lock"), "running-session")
  await renderDashboard()
  const frame = await waitFrame("· integrating")
  expect(frame).toContain("Execution: running · ")
})
test("a stopping run does not repeat its stop phase after the stop label", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Birch")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      slug: SLUG,
      phase: "stopping",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {
        a: checkpointTask("done", "a"),
        b: checkpointTask("develop", "b"),
      },
    } satisfies Checkpoint),
  )
  await writeFile(join(directory, "run.lock"), "running-session")
  await renderDashboard()
  const frame = await waitFrame("b (develop)")
  expect(frame).toContain("Execution: stop requested · ")
  expect(frame).not.toContain("stopping")
})
test("a plan shows its run's elapsed time and token total, with the breakdown in its details", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      execution: "stopped",
      elapsedMs: RUN_ELAPSED_MS,
      tokens: RUN_TOKENS,
    })),
  )
  await renderDashboard()
  const frame = await waitFrame("Execution: stopped · 3m 12s · 12.3k tok")
  expect(frame).toContain(
    "Tokens: in 10.0k · out 2.0k · reasoning 0 · cache read 300 · cache write 0",
  )
})
test("a task shows the time and tokens its work has taken beside its status", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      tasks: plan.tasks.map((task) => ({
        ...task,
        stage: "develop",
        status: "in_progress",
        elapsedMs: RUN_ELAPSED_MS,
        tokens: RUN_TOKENS,
      })),
    })),
  )
  const harness = await renderDashboard()
  harness.run("tree.expand.right")
  harness.run("plan.next")
  harness.run("plan.next")
  // The Tasks branch details list every task with the same status label the sidebar rows carry.
  expect(await waitFrame("▶ processing (develop) · 3m 12s · 12.3k tok")).toContain(
    "▶ processing (develop) · 3m 12s · 12.3k tok",
  )
})
test("a reload that inserts a plan above the selection keeps run targeting the selected plan", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const sent = runServices(harness)
  await addPlan([packet("z", "Zed")], "0002-zeta")
  harness.tick()
  const frame = await waitFrame("0002-zeta")
  expect(frame).toContain(`Plan: ${SLUG}`)
  harness.run("run")
  await settle()
  expect(sent).toEqual([expect.objectContaining({ name: IMPLEMENT_COMMAND_NAME, text: SLUG })])
})
test("a historical packet loads on selection without a poll and stays fresh while expanded", async () => {
  const plan = await fixture([packet("a", "Old", "done")])
  const path = join(plan, taskPacketRelPath("0-packet"))
  await addPlan([packet("z", "Zed")], "0002-zeta")
  const fs = await import("node:fs/promises")
  const reads = spyOn(fs, "readFile")
  const harness = await renderDashboard()
  expect(reads.mock.calls.some(([file]) => file === path)).toBe(false)
  await writeFile(path, packet("a", "Revised", "done"))
  harness.run("plan.next")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  await waitFrame("a: Revised")
  await writeFile(path, packet("a", "Updated", "done"))
  harness.tick()
  await waitFrame("a: Updated", "a: Revised")
})
test("a failed detail load reports the error and keeps the selected plan until refresh", async () => {
  await fixture([packet("a", "Ash")])
  await addPlan([packet("z", "Zed")], "0002-zeta")
  const harness = await renderDashboard()
  const dashboard = await import("@makina/core/dashboard.ts")
  spyOn(dashboard, "loadDashboardPlan").mockRejectedValueOnce(new Error("detail read failed"))
  harness.run("plan.next")
  expect(await waitFrame("refresh failed: detail read failed")).toContain(`Plan: ${SLUG}`)
  harness.run("refresh")
  await waitFrame(`Plan: ${SLUG}`, "refresh failed")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  await waitFrame("a: Ash")
})
test("a reload keeps an expanded plan's document row selected when rows shift", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  harness.run("tree.expand.right")
  harness.run("plan.next") // Timeline.
  harness.run("plan.next") // Tasks.
  harness.run("plan.next") // PLAN.md.
  await waitFrame("Build the widget.", `Plan: ${SLUG}`)
  await addPlan([packet("z", "Zed")], "0002-zeta")
  harness.tick()
  const frame = await waitFrame(["0002-zeta", "Build the widget."], `Plan: ${SLUG}`)
  const marked = frame.split("\n").find((line) => line.includes("▶"))
  expect(marked).toContain("PLAN.md")
})
test("an older reload that resolves last never replaces a newer snapshot", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const dashboardModule = await import("@makina/core/dashboard.ts")
  const plans = await dashboardModule.loadDashboardPlans(root)
  const stale = Promise.withResolvers<typeof plans>()
  const fresh = Promise.withResolvers<typeof plans>()
  const later = Promise.withResolvers<typeof plans>()
  const load = spyOn(dashboardModule, "loadDashboardPlans")
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
    .mockReturnValueOnce(later.promise)
  harness.tick()
  // A poll while a load is in flight is skipped rather than piling up.
  harness.tick()
  harness.run("refresh")
  expect(load).toHaveBeenCalledTimes(2)
  fresh.resolve(plans.map((plan) => ({ ...plan, status: "Fresh status" })))
  await waitFrame("Status: Fresh status")
  stale.resolve(plans.map((plan) => ({ ...plan, status: "Stale status" })))
  // A poll starts a load only once no other is in flight, so a third load shows the older one ended.
  const ended = await pollUntil(
    () => {
      if (load.mock.calls.length === LATER_LOAD) {
        return true
      }
      harness.tick()
      return false
    },
    { attempts: FRAME_WAIT.timeoutMs / FRAME_WAIT.intervalMs, intervalMs: FRAME_WAIT.intervalMs },
  )
  expect(ended).toBe(true)
  await setup?.renderOnce()
  const frame = setup?.captureCharFrame() ?? ""
  expect(frame).toContain("Status: Fresh status")
  expect(frame).not.toContain("Stale status")
  later.resolve(plans)
})
