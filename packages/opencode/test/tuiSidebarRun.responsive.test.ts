/**
 * The run view fits the columns it is given. The run panel may be dragged narrow or wide, so
 * the same view is rendered through the real OpenTUI runtime at each width and the shape of
 * its card, rows and bar is read off the frame.
 */

import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { formatDuration } from "@makina/core/progress.ts"
import {
  editRunCheckpoint,
  useDashboardFixtures,
  withDashboardState,
} from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { RUN_VIEW_PADDING } from "../src/runViewLayout.ts"
import { registerRunSidebar } from "../src/tuiSidebarRun.tsx"
import { sidebarClaim, sidebarContext, waitForFrame } from "./tuiSidebarFixture.ts"

const scratch = scratchDirectories("makina-sidebar-fit-")

const HEIGHT = 30

/** A narrow panel, about what the host's sidebar once gave the view. */
const NARROW_PANEL_WIDTH = 37

/** A width where a card's track and totals fit on one line but not with its stage as well. */
const MID_WIDTH = 60

/** A width like a session panel at about half of a wide terminal. */
const PANEL_WIDTH = 110

/** Three hours, so the running task's clock reads the same for a whole minute of test. */
const RUNNING_FOR_MS = 10_800_000

const FINISHED_AFTER_MS = 90_000

const SPEND = { input: 1500, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

const LONG_TITLE = "Finish earlier with a rather long title"

const TRACK = "\u2501\u2501 \u2501\u2501 \u2500\u2500 \u2500\u2500 \u2500\u2500 \u2500\u2500"

const SIGMA = "\u03a3"

const ELLIPSIS = "\u2026"

const FOCUS_POLL = { attempts: 50, intervalMs: 5 }

const MAX_SETTLE_FRAMES = 200

const SETTLE_DELAY_MS = 5

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(noop)
  setup = undefined
})

/** The fixture's run with a running task that has a run time and spend, and a finished one. */
async function seedTotals(root: string, runDir: string): Promise<void> {
  await writeFile(
    join(root, "docs", "plans", "0001-add-widget", "tasks", "0103-done.md"),
    `---\nid: finished\ntitle: ${LONG_TITLE}\nstatus: done\n---\n`,
  )
  await editRunCheckpoint(runDir, (checkpoint) => {
    const { widget } = checkpoint.tasks
    if (!widget) {
      throw new Error("The fixture run has no widget task")
    }
    widget.startedAt = Date.now() - RUNNING_FOR_MS
    widget.tokens = SPEND
    checkpoint.tasks.finished = {
      ...widget,
      stage: "done",
      startedAt: 0,
      finishedAt: FINISHED_AFTER_MS,
      tokens: SPEND,
    }
  })
}

/** Render until two frames in a row match, since the view re-fits itself after its first measure. */
async function settle(previous: string, attempt: number): Promise<string[]> {
  if (!setup) {
    throw new Error("Missing renderer")
  }
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if ((frame === previous && attempt > 1) || attempt >= MAX_SETTLE_FRAMES) {
    return frame.split("\n")
  }
  await new Promise<void>((resolve) => setTimeout(resolve, SETTLE_DELAY_MS))
  return settle(frame, attempt + 1)
}

/** Render the run view `width` columns wide and return its settled frame's lines. */
async function settledLines(root: string, width: number): Promise<string[]> {
  await setup?.dispose()
  const claim = sidebarClaim(sidebarContext(root))
  setup = await testRender(() => claim({ sessionID: "sidebar" }) as never, {
    width,
    height: HEIGHT,
  })
  await waitForFrame(setup, ["Build widget", "Finish earlier"])
  return settle("", 0)
}

/** The lines of `lines` from the first one holding `needle` on. */
function linesFrom(lines: string[], needle: string): string[] {
  const index = lines.findIndex((line) => line.includes(needle))
  if (index < 0) {
    throw new Error(`No line of the frame holds ${needle}`)
  }
  return lines.slice(index)
}

/** The cells of the progress bar on the line holding the run's counter. */
function barCells(lines: string[]): number {
  const line = lines.find((candidate) => candidate.includes("1/2")) ?? ""
  return [...line].filter((character) => character === "\u2588" || character === "\u2591").length
}

test("in a narrow panel a card stacks its stage, track and totals and a row drops its spend", async () => {
  await withDashboardState(scratch, "fit-narrow", async ({ root, stateBase }) => {
    await seedTotals(root, await useDashboardFixtures(root, stateBase))
    const card = linesFrom(await settledLines(root, NARROW_PANEL_WIDTH), "develop \u00b7")
    expect(card[0]).not.toContain("\u2501")
    expect(card[1]).toContain(TRACK)
    expect(card[1]).not.toContain(SIGMA)
    expect(card[2]).toContain(
      `${SIGMA} ${formatDuration(RUNNING_FOR_MS)} \u00b7 ${formatTokenTotal(SPEND)}`,
    )
    const row = linesFrom(card, "finished")[0] ?? ""
    expect(row).toContain(ELLIPSIS)
    expect(row).toContain(formatDuration(FINISHED_AFTER_MS))
    expect(row).not.toContain("tok")
  })
})

test("at a middle width the track and totals share a line under the stage", async () => {
  await withDashboardState(scratch, "fit-middle", async ({ root, stateBase }) => {
    await seedTotals(root, await useDashboardFixtures(root, stateBase))
    const card = linesFrom(await settledLines(root, MID_WIDTH), "develop \u00b7")
    expect(card[0]).not.toContain("\u2501")
    expect(card[1]).toContain(TRACK)
    expect(card[1]).toContain(SIGMA)
  })
})

test("in a wide panel a card keeps its stage, track and totals on one line and a row keeps its whole title and spend", async () => {
  await withDashboardState(scratch, "fit-wide", async ({ root, stateBase }) => {
    await seedTotals(root, await useDashboardFixtures(root, stateBase))
    const card = linesFrom(await settledLines(root, PANEL_WIDTH), "develop \u00b7")
    expect(card[0]).toContain(TRACK)
    expect(card[0]).toContain(SIGMA)
    const row = linesFrom(card, "finished")[0] ?? ""
    expect(row).toContain(LONG_TITLE)
    expect(row).toContain(`${formatDuration(FINISHED_AFTER_MS)} \u00b7 ${formatTokenTotal(SPEND)}`)
  })
})

test("the progress bar fills all the width its counter leaves, at every width", async () => {
  await withDashboardState(scratch, "fit-bar", async ({ root, stateBase }) => {
    await seedTotals(root, await useDashboardFixtures(root, stateBase))
    const counter = " 1/2 50%"
    const narrow = barCells(await settledLines(root, NARROW_PANEL_WIDTH))
    const wide = barCells(await settledLines(root, PANEL_WIDTH))
    expect(narrow).toBe(NARROW_PANEL_WIDTH - 2 * RUN_VIEW_PADDING - counter.length)
    expect(wide).toBe(PANEL_WIDTH - 2 * RUN_VIEW_PADDING - counter.length)
  })
})

test("the run panel names the empty state instead of drawing nothing, and ignores other panels", async () => {
  await withDashboardState(scratch, "fit-rest", async ({ root }) => {
    const claim = sidebarClaim(sidebarContext(root), "session.panel")
    setup = await testRender(
      () => claim({ name: "makina.run", sessionID: "sidebar" } as never) as never,
      { width: PANEL_WIDTH, height: HEIGHT },
    )
    expect(await waitForFrame(setup, "No Makina run is live.")).toContain("No Makina run is live.")
    await setup.dispose()
    setup = await testRender(
      () => claim({ name: "someone.else", sessionID: "sidebar" } as never) as never,
      { width: PANEL_WIDTH, height: HEIGHT },
    )
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("No Makina run is live.")
  })
})

/** The sidebar's commands registered against a recording panel and toast host. */
function panelHost(opens: boolean) {
  const events: string[] = []
  const commands = new Map<string, () => void>()
  let active: { name: string; [SESSION_ID_FIELD]: string } | undefined
  const remembered = new Map<string, object>()
  const context = {
    storage: {
      memory: (key: string, options: { initial: object }) => {
        const value = remembered.get(key) ?? options.initial
        remembered.set(key, value)
        return [value, (mutation: (draft: object) => void) => mutation(value)]
      },
    },
    keymap: {
      layer: (factory: () => { commands: Array<{ id: string; run: () => void }> }) => {
        for (const command of factory().commands) {
          commands.set(command.id, command.run)
        }
        return noop
      },
      dispatch: (id: string) => events.push(`dispatch ${id}`),
    },
    ui: {
      slot: () => noop,
      router: { current: () => ({ type: "session", [SESSION_ID_FIELD]: "first" }) },
      panel: {
        current: () => active,
        open: (name: string) => {
          events.push(`open ${name}`)
          if (opens) {
            active = { name, [SESSION_ID_FIELD]: "first" }
          }
          return opens
        },
        close: () => {
          events.push("close")
          active = undefined
        },
      },
      toast: { show: (toast: { title: string }) => events.push(`toast ${toast.title}`) },
    },
  } as unknown as TuiContext
  registerRunSidebar(context)
  return { events, run: () => commands.get("makina.run.panel")?.() }
}

test("the run panel command opens the panel, hands focus back to the prompt, and closes it when it is the open one", async () => {
  const host = panelHost(true)
  host.run()
  host.run()
  expect(await pollUntil(() => host.events.includes("dispatch pane.focus.left"), FOCUS_POLL)).toBe(
    true,
  )
  expect(host.events).toEqual(["open makina.run", "close", "dispatch pane.focus.left"])
})

test("the run panel command tells the person when the host cannot open a panel", () => {
  const host = panelHost(false)
  host.run()
  expect(host.events).toEqual(["open makina.run", "toast Could not open the Makina run panel"])
})
