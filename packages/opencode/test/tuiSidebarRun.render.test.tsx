/**
 * The run panel rendered through the real OpenTUI runtime: the host claims the
 * `session.panel` slot with the panel's own render, so the test drives the very
 * claim the host drives, inside the host's own error boundary. A nested `<text>`
 * inside a `<text>` is refused by OpenTUI's text node, so every styled run of text
 * inside a `<text>` is a `<span>`.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { writeFactoryActivity } from "@makina/core/progress.ts"
import {
  editRunCheckpoint,
  useDashboardFixtures,
  withDashboardState,
} from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { ErrorBoundary } from "solid-js"
import { sidebarClaim, sidebarContext, waitForFrame } from "./tuiSidebarFixture.ts"

const scratch = scratchDirectories("makina-sidebar-")

const WIDTH = 60

const HEIGHT = 30

/** Gates of the fixture run's final sweep. */
const SWEEP_GATES = 9

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

test("the sidebar renders a live run's tasks without the runtime refusing its text", async () => {
  await withDashboardState(scratch, "sidebar", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const context = sidebarContext(root)
    const claim = sidebarClaim(context)
    // The host wraps a slot claim in an error boundary and reports what crossed it
    // as a plugin error, so the test reads the failure the same way.
    const failures: string[] = []
    setup = await testRender(
      () => (
        <ErrorBoundary
          fallback={(error) => {
            failures.push(error instanceof Error ? error.message : String(error))
            return <text>sidebar failed</text>
          }}
        >
          {claim({ sessionID: "sidebar" }) as never}
        </ErrorBoundary>
      ),
      { width: WIDTH, height: HEIGHT },
    )
    const frame = await waitForFrame(setup, ["0001-add-widget", "widget", "Build widget"])
    expect(failures).toEqual([])
    expect(frame).toContain("Makina")
    // The run's progress bar, its tally and the task's stage track are all drawn.
    expect(frame).toContain("░")
    expect(frame).toContain("●")
    expect(frame).toContain("develop")
    expect(frame).toContain("━━")
  })
})

test("the sidebar draws a card only for the work under way, and rows for what waits and what is done", async () => {
  await withDashboardState(scratch, "sidebar-groups", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const plan = join(root, "docs", "plans", "0001-add-widget")
    await mkdir(join(plan, "tasks"), { recursive: true })
    await writeFile(
      join(plan, "tasks", "0102-gadget.md"),
      "---\nid: gadget\ntitle: Build gadget\nstatus: todo\n---\n",
    )
    await writeFile(
      join(plan, "tasks", "0103-done.md"),
      "---\nid: finished\ntitle: Finish earlier\nstatus: done\n---\n",
    )
    const context = sidebarContext(root)
    const claim = sidebarClaim(context)
    const failures: string[] = []
    setup = await testRender(
      () => (
        <ErrorBoundary
          fallback={(error) => {
            failures.push(error instanceof Error ? error.message : String(error))
            return <text>sidebar failed</text>
          }}
        >
          {claim({ sessionID: "sidebar" }) as never}
        </ErrorBoundary>
      ),
      { width: WIDTH, height: HEIGHT },
    )
    const frame = await waitForFrame(setup, [
      "RUNNING",
      "WAITING",
      "DONE",
      "Build gadget",
      "Finish earlier",
    ])
    expect(failures).toEqual([])
    // The three groups are named with their counts, as the second host's pane names them.
    expect(frame).toContain("RUNNING 1")
    expect(frame).toContain("WAITING 1")
    expect(frame).toContain("DONE 1")
    // Only the running task is drawn in a card; the others take a plain row.
    const borders = frame.split("\n").filter((line) => line.includes("\u256d"))
    expect(borders).toHaveLength(1)
    expect(frame).toContain("Build widget")
    expect(frame).toContain("Build gadget")
    expect(frame).toContain("Finish earlier")
  })
})

test("the run panel names a plan's automatic repair as repairing and lists no task as running", async () => {
  await withDashboardState(scratch, "sidebar-repair", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    await writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid }))
    await writeFile(
      join(root, "docs", "plans", "0001-add-widget", "tasks", "0101-widget.md"),
      "---\nid: widget\ntitle: Build widget\nstatus: todo\n---\n",
    )
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.phase = "stopped"
      const task = checkpoint.tasks.widget
      if (task) {
        task.stage = "develop"
      }
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["WAITING", "Build widget"])
    expect(frame).toContain("WAITING 1")
    expect(frame).toContain("repairing")
    expect(frame).not.toContain("RUNNING")
    expect(frame).not.toContain("develop")
  })
})

test("the run panel names the final plan gates of a run whose tasks are all landed", async () => {
  await withDashboardState(scratch, "sidebar-gates", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.phase = "integrating"
      for (const task of Object.values(checkpoint.tasks)) {
        task.stage = "done"
      }
    })
    const now = Date.now()
    await writeFactoryActivity(root, "0001-add-widget", {
      stage: "gates",
      label: "widget/look-budget",
      completed: 2,
      total: SWEEP_GATES,
      startedAt: now,
      updatedAt: now,
      lastProgressAt: now,
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["Final plan gates", "widget/look-budget"])
    expect(frame).toContain(`Final plan gates 3/${SWEEP_GATES} · 0001-add-widget`)
    expect(frame).toContain("elapsed")
    expect(frame).not.toContain("Automatic repair")
  })
})

test("the run panel names an automatic repair and the blocker it repairs", async () => {
  await withDashboardState(scratch, "sidebar-repair-blocker", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    await writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid }))
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.phase = "failed"
      checkpoint.failureReason = "final plan gate look-budget failed"
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["Automatic repair", "Blocker:"])
    expect(frame).toContain("Automatic repair · 0001-add-widget")
    expect(frame).toContain("Blocker: final plan gate look-budget failed")
    expect(frame).toContain("the run resumes by itself")
    expect(frame).not.toContain("Final plan gates")
  })
})

test("the run panel shows a failed task's cause under its row", async () => {
  await withDashboardState(scratch, "sidebar-cause", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await editRunCheckpoint(runDir, (checkpoint) => {
      const task = checkpoint.tasks.widget
      if (task) {
        task.stage = "failed"
        task.failureReason = "gates kept failing: widget-proof"
      }
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["DONE", "gates kept failing"])
    expect(frame).toContain("gates kept failing: widget-proof")
  })
})

test("at rest the run panel names the run that failed, its cause and how to resume it", async () => {
  await withDashboardState(scratch, "sidebar-rest", async ({ root, stateBase }) => {
    const runDir = await useDashboardFixtures(root, stateBase)
    await rm(join(runDir, "run.lock"))
    await editRunCheckpoint(runDir, (checkpoint) => {
      checkpoint.phase = "failed"
      checkpoint.failureReason = "final plan gate look-budget failed"
    })
    const claim = sidebarClaim(sidebarContext(root))
    setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
      width: WIDTH,
      height: HEIGHT,
    })
    const frame = await waitForFrame(setup, ["Run failed", "resumes it"])
    expect(frame).toContain("No Makina run is live.")
    expect(frame).toContain("Run failed · 0001-add-widget")
    expect(frame).toContain("final plan gate look-budget failed")
    expect(frame).toContain("/makina-implement 0001-add-widget resumes it")
  })
})
