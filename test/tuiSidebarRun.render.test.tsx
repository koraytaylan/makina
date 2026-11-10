/**
 * The run sidebar rendered through the real OpenTUI runtime: the host claims the
 * `sidebar.content` slot with the sidebar's own render, so the test drives the very
 * claim the host drives, inside the host's own error boundary. A nested `<text>`
 * inside a `<text>` is refused by OpenTUI's text node, so every styled run of text
 * inside a `<text>` is a `<span>`.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { ErrorBoundary } from "solid-js"
import { noop } from "../src/noop.ts"
import { registerRunSidebar } from "../src/opencode/tuiSidebarRun.tsx"
import { useDashboardFixtures, withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-sidebar-")

const WIDTH = 60

const HEIGHT = 30

const MAX_FRAMES = 2000

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

/** The theme tokens the sidebar reads, as the host's resolved theme supplies them. */
function sidebarTokens() {
  const base = RGBA.fromHex("#eeeeee")
  const muted = RGBA.fromHex("#888888")
  const accent = RGBA.fromHex("#4488ff")
  return {
    text: {
      base,
      muted,
      feedback: {
        warning: { base: RGBA.fromHex("#ffff88"), muted },
        success: { base: RGBA.fromHex("#88ff88"), muted },
        error: { base: RGBA.fromHex("#ff8888"), muted },
        info: { base: RGBA.fromHex("#88ffff"), muted },
      },
    },
    hue: { accent: { 400: accent } },
  } as unknown as TuiContext["theme"]
}

/**
 * The host context the sidebar reads: the session's directory, the theme, and the
 * keymap layer its toggle command registers.
 */
function sidebarContext(root: string): TuiContext {
  return {
    theme: sidebarTokens(),
    location: { directory: root },
    keymap: { layer: () => noop },
    data: {
      session: { get: () => undefined },
      location: { default: () => ({ directory: root }) },
    },
  } as unknown as TuiContext
}

/** The claim the sidebar registers for the host's `sidebar.content` slot. */
function sidebarClaim(context: TuiContext) {
  let claim: ((input: { sessionID: string }) => unknown) | undefined
  const slot = (value: { append: string; render: (input: { sessionID: string }) => unknown }) => {
    claim = value.render
    return noop
  }
  registerRunSidebar({ ...context, ui: { slot } } as unknown as TuiContext)
  if (!claim) {
    throw new Error("The sidebar registered no slot claim")
  }
  return claim
}

/** Render bounded settling frames until every needle is present. */
async function waitFrame(needle: string | string[], attempt = 0): Promise<string> {
  if (!setup) {
    throw new Error("Missing renderer")
  }
  const needles = typeof needle === "string" ? [needle] : needle
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if (needles.every((value) => frame.includes(value))) {
    return frame
  }
  if (attempt >= MAX_FRAMES) {
    return frame
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  return waitFrame(needle, attempt + 1)
}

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
    const frame = await waitFrame(["0001-add-widget", "widget", "Build widget"])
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
    const frame = await waitFrame(["RUNNING", "WAITING", "DONE", "Build gadget", "Finish earlier"])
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
