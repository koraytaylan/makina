import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { MarkdownRenderable, RGBA, ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { registeredTask, stopRequestPath } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { stopRequestReason } from "../src/checkpointStop.ts"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import {
  DASHBOARD_DETAIL_ID,
  DASHBOARD_SIDEBAR_ID,
  DASHBOARD_TIMELINE_SELECTED_ID,
  dashboardSidebarWidth,
  detailContentWidth,
} from "../src/dashboardLayout.ts"
import { RUN_ADMISSION_GRACE_MS } from "../src/dashboardRun.ts"
import { truncateLabel } from "../src/dashboardWaveLabels.ts"
import { TIMELINE_UNGROUPED_LABEL } from "../src/dashboardWaves.ts"
import {
  INVOKING_SESSION_ID_KEY,
  MODEL_ID_KEY,
  PARENT_ID_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "../src/externalKeys.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { noop } from "../src/noop.ts"
import { READABLE_TOAST_DURATION_MS, RUN_ADMISSIONS_REGISTRY } from "../src/opencode/tuiCommand.ts"
import { MakinaDashboard } from "../src/opencode/tuiDashboard.tsx"
import { registerMakinaDashboard } from "../src/opencode/tuiDashboardRegister.tsx"
import { type Checkpoint, DEFAULT_BASE_BRANCH, type TaskCheckpoint } from "../src/types.ts"
import { required } from "./required.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
const MAX_FRAMES = 2000
const POLL_INTERVAL_MS = 2000
const WIDE_WIDTH = 180
const FRAME_HEIGHT = 60
const NARROW_WIDTH = 40
const COMPACT_WIDTH = 55
const SMALLEST_WIDTH = 24
/** Panel widths where the sidebar sits at its minimum clamp, just above it, and on its ratio. */
const SIDEBAR_MIN_CLAMP_WIDTH = 60
const SIDEBAR_MID_WIDTH = 85
const SIDEBAR_RATIO_WIDTH = 150
const SLUG = "0001-widget"
const ACCENT_HUE_STEP = 400
const SUBTITLE = "Timeline — logical order, not elapsed time"
const FOOTER =
  "↑↓ navigate · →/enter expand/open · ← collapse/back/close · tab pane · i run/resume · s stop · r refresh · esc/q close"
const WORKSTREAM_ROW_INDENT = "    "
const GROUP_LABEL_LIMIT = 26
const LONG_WORKSTREAM_LENGTH = GROUP_LABEL_LIMIT + WORKSTREAM_ROW_INDENT.length
const LONG_WORKSTREAMS = ["A".repeat(LONG_WORKSTREAM_LENGTH), "B".repeat(LONG_WORKSTREAM_LENGTH)]
const GROUPED_UNRESOLVED_COUNT = 3
const FLAT_TIMELINE_OCCURRENCES = 3
/** Exact grouped-fixture Timeline page order: subtitle, wave header, groups, rows, and markers. */
const GROUPED_TIMELINE_ORDER = [
  SUBTITLE,
  "W1",
  "W2",
  "W3",
  "▾ B · 3 tasks",
  "b: Base",
  "Unresolved",
  "! duplicate-id · d: First",
  "! unknown-dependency · u: Missing",
  "▾ a · 4 tasks",
  "z: Later",
  "Unresolved",
  "! duplicate-id · d: Second",
  "! cycle, upstream-unresolved · c: Loop",
  "! ambiguous-dependency · a: Ambiguous",
  "▾ No workstream · 2 tasks",
  "f: Fallback",
  "Unresolved",
  "! upstream-unresolved · t: Blocked",
]
let root = ""
let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose()
  setup = undefined
  mock.restore()
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
  root = ""
})

/** Trim trailing blanks and empty lines so failure messages show real rendered content. */
function visibleFrame(frame: string): string {
  return frame
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join("\n")
}

/** Render bounded settling frames until every needle is present and the absent one is not. */
async function waitFrame(
  needle: string | string[],
  absent = "",
  diagnostic = "",
  attempt = 0,
): Promise<string> {
  if (!setup) {
    throw new Error("Missing renderer")
  }
  let needles: string[]
  if (typeof needle === "string") {
    needles = [needle]
  } else {
    needles = needle
  }
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if (needles.every((value) => frame.includes(value)) && !(absent && frame.includes(absent))) {
    return visibleFrame(frame)
  }
  if (attempt >= MAX_FRAMES) {
    throw new Error(`Dashboard ${diagnostic} did not show ${needle}: ${visibleFrame(frame)}`)
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  return waitFrame(needle, absent, diagnostic, attempt + 1)
}

function dashboardTokens() {
  const base = RGBA.fromHex("#eeeeee")
  const muted = RGBA.fromHex("#888888")
  const accent = RGBA.fromHex("#4488ff")
  const text = {
    base,
    muted,
    feedback: {
      warning: { base: RGBA.fromHex("#ffff88"), muted },
      success: { base: RGBA.fromHex("#88ff88"), muted },
      error: { base: RGBA.fromHex("#ff8888"), muted },
      info: { base: RGBA.fromHex("#88ffff"), muted },
    },
  } satisfies Pick<TuiContext["theme"]["text"], "base" | "muted" | "feedback">
  const background = {
    base: RGBA.fromHex("#111111"),
    raised: { base: RGBA.fromHex("#222222"), high: RGBA.fromHex("#333333"), max: base },
  } satisfies Pick<TuiContext["theme"]["background"], "base" | "raised">
  const markdown = {
    heading: accent,
    strong: base,
    emphasis: base,
    code: base,
    link: accent,
    listItem: base,
    blockQuote: muted,
  } satisfies Partial<TuiContext["theme"]["markdown"]>
  const syntax = { comment: muted, string: base } satisfies Partial<TuiContext["theme"]["syntax"]>
  const hue = { accent: { [ACCENT_HUE_STEP]: accent } } satisfies {
    accent: Pick<TuiContext["theme"]["hue"]["accent"], typeof ACCENT_HUE_STEP>
  }
  return { text, background, markdown, syntax, hue }
}

/**
 * Replaces the dashboard's poll interval with a manual trigger: the returned `run` fires the
 * most recently registered poll handler, and the interval itself never runs.
 */
function captureDashboardPoll(): { run: () => void } {
  const poll = { run: noop }
  const originalSetInterval = globalThis.setInterval
  spyOn(globalThis, "setInterval").mockImplementation(
    new Proxy(originalSetInterval, {
      apply(target, receiver: unknown, args: unknown[]) {
        const [handler, interval, ...parameters] = args
        if (interval !== POLL_INTERVAL_MS) {
          return Reflect.apply(target, receiver, args)
        }
        poll.run = () => {
          if (typeof handler === "function") {
            Reflect.apply(handler, receiver, parameters)
          }
        }
        return Reflect.apply(target, receiver, [noop, interval])
      },
    }),
  )
  return poll
}

function dashboardHarness(running = false) {
  const poll = captureDashboardPoll()
  const commands = new Map<string, { run: () => unknown; enabled?: boolean | (() => boolean) }>()
  const modes = new Map<string, string | undefined>()
  const layer: TuiContext["keymap"]["layer"] = (factory) => {
    const declared = factory()
    for (const command of declared.commands ?? []) {
      // Inline commands without ids cannot be captured or run by id.
      if (command.id && command.run) {
        commands.set(command.id, { run: command.run, enabled: command.enabled })
        modes.set(command.id, declared.mode)
      }
    }
    return noop
  }
  // Only unused host services are omitted; every consumed theme token is checked above.
  const context = {
    theme: dashboardTokens(),
    keymap: { layer },
    data: {
      session: {
        status: (id: string) => {
          if (running && id === "running-session") {
            return "running"
          }
          return "idle"
        },
      },
    },
    ui: { format: { path: (path: string) => path } },
  } as unknown as TuiContext
  return {
    context,
    onClose: mock(noop),
    tick: () => poll.run(),
    /**
     * Whether the host keymap would dispatch a command while `active` is the
     * current input mode: a layer without a mode belongs to the base mode and
     * only "global" opts out of mode filtering.
     */
    reachable(id: string, active: string) {
      const command = `makina.dashboard.${id}`
      if (!commands.has(command)) {
        throw new Error(`Missing command ${id}`)
      }
      const mode = modes.get(command) ?? "base"
      return mode === "global" || mode === active
    },
    run(id: string) {
      const command = commands.get(`makina.dashboard.${id}`)
      if (!command) {
        throw new Error(`Missing command ${id}`)
      }
      command.run()
    },
    enabled(id: string) {
      const command = commands.get(`makina.dashboard.${id}`)
      if (!command) {
        throw new Error(`Missing command ${id}`)
      }
      if (typeof command.enabled !== "function") {
        throw new Error(`Missing enabled closure ${id}`)
      }
      return command.enabled()
    },
  }
}

async function fixture(packets: string[] = []) {
  const cache = hostEnvironment().TMPDIR ?? join(homedir(), ".cache")
  await mkdir(cache, { recursive: true })
  root = await mkdtemp(join(cache, "makina-dashboard-render-"))
  return addPlan(packets)
}

async function addPlan(packets: string[], slug = SLUG) {
  const plan = join(root, "docs/plans", slug)
  await mkdir(join(plan, "tasks"), { recursive: true })
  await writeFile(join(plan, "PLAN.md"), "Build the widget.\n")
  await writeFile(
    join(plan, "STATUS.md"),
    "# Plan 0001 — Widget\n- **Status:** Planned.\n- **Progress:** Ready.\n- **Outcome:** Visible.\n",
  )
  await Promise.all(
    packets.map((content, index) => writeFile(join(plan, "tasks", `${index}-packet.md`), content)),
  )
  return plan
}

/** Task packet frontmatter and body with optional dependencies and workstream grouping. */
function packet(
  id: string,
  title: string,
  status = "todo",
  options: { dependencies?: string[]; workstream?: string; gated?: boolean } = {},
) {
  let group: string
  if (options.workstream === undefined) {
    group = ""
  } else {
    group = `workstream: ${JSON.stringify(options.workstream)}\n`
  }
  let gated: "" | "gated: true\n"
  if (options.gated) {
    gated = "gated: true\n"
  } else {
    gated = ""
  }
  return `---\nid: ${id}\ntitle: ${title}\nstatus: ${status}\ndepends_on: ${JSON.stringify(options.dependencies ?? [])}\n${group}${gated}---\nPacket body ${title}.\n`
}

async function renderDashboard(
  width = WIDE_WIDTH,
  panelWidth = () => width,
  running = false,
  ready: string = (width <= NARROW_WIDTH && SLUG) || "Widget",
) {
  const harness = dashboardHarness(running)
  setup = await testRender(
    () => (
      <MakinaDashboard
        root={root}
        sessionID="dashboard"
        panelWidth={panelWidth()}
        onClose={harness.onClose}
        context={harness.context}
      />
    ),
    { width, height: FRAME_HEIGHT },
  )
  await waitFrame(ready)
  return harness
}

function selectTimeline(harness: ReturnType<typeof dashboardHarness>) {
  harness.run("tree.expand.right")
  harness.run("plan.next")
}

function selectedTimelineText(): string | undefined {
  const row = setup?.renderer.root.findDescendantById(DASHBOARD_TIMELINE_SELECTED_ID)
  if (row instanceof TextRenderable) {
    return row.plainText
  }
  return undefined
}

test("Left closes only an already-collapsed sidebar plan", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
  harness.onClose.mockClear()
  harness.run("tree.expand.right")
  harness.run("tree.collapse")
  await waitFrame("▸ 0001-widget", "Timeline")
  expect(harness.onClose).not.toHaveBeenCalled()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})

test("Left on an empty dashboard closes it as the footer advertises", async () => {
  await fixture()
  await rm(join(root, "docs"), { recursive: true, force: true })
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, false, "No plans found")
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})

test("sidebar Tasks expands through workstreams to exact packets and collapses one level at a time", async () => {
  await fixture([
    packet("a", "Ash", "done", { workstream: "Build" }),
    packet("b", "Bee", "in_progress", { workstream: "Build" }),
    packet("c", "Cat", "failed"),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  await waitFrame("▸ Build")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  let frame = await waitFrame(["a: Ash", "b: Bee", "✓ done", "▶ processing", "Packet body Ash"])
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("c: Cat") // Fallback workstream remains collapsed.
  harness.run("tree.expand.right") // Packet detail focus.
  expect(harness.enabled("plan.next")).toBe(false)
  harness.run("tree.collapse") // Back to the sidebar task.
  harness.run("tree.collapse") // Collapse and select Build.
  frame = await waitFrame("▸ Build", "Packet body Ash")
  expect(frame).not.toContain("Packet body Ash")
  harness.run("tree.collapse") // Tasks root.
  harness.run("tree.collapse") // Collapse Tasks.
  await waitFrame("▸ Tasks", "▸ Build")
  harness.run("tree.collapse") // Plan.
  harness.run("tree.collapse") // Collapse plan, but do not close.
  await waitFrame("▸ 0001-widget", "Timeline")
  expect(harness.onClose).not.toHaveBeenCalled()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})

test("sidebar and chart timeline expose readable statuses for every task state", async () => {
  await fixture([
    packet("a", "Todo"),
    packet("b", "Active", "in_progress"),
    packet("c", "Review", "in_review"),
    packet("d", "Done", "done"),
    packet("e", "Failed", "failed"),
    packet("f", "Unknown", "invalid"),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const statuses = ["○ todo", "▶ processing", "◇ review", "✓ done", "✗ failed", "? unknown"]
  await waitFrame(statuses)
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // First task.
  const frame = await waitFrame([...statuses, "Packet body Todo"])
  expect(frame).not.toContain(SUBTITLE)
  for (const status of statuses) {
    expect(occurrences(frame, status)).toBe(1)
  }
})

test("legacy gated packets stay visible, read as gated and reconcile every task count", async () => {
  await fixture([packet("a", "Ash"), packet("g", "Gate", "todo", { gated: true })])
  const harness = await renderDashboard()
  selectTimeline(harness)
  let frame = await waitFrame(["Timeline", "2 tasks (1 gated)", "⊘ gated", "g: Gate (gated)"])
  expect(occurrences(frame, "○ todo")).toBe(1) // Only the runnable packet reads as todo.
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  frame = await waitFrame(["No workstream", "- ⊘ gated · g: Gate (gated)"])
  const reconciledRows = ["Timeline", "Tasks", "No workstream"]
  expect(occurrences(frame, "2 tasks (1 gated)")).toBe(reconciledRows.length)
  harness.run("plan.next") // First task leaf.
  harness.run("plan.next") // Gated task leaf.
  frame = await waitFrame("Packet body Gate")
  expect(frame).toContain("g: Gate (gated)")
  expect(frame).toContain("⊘ gated")
})

function checkpointTask(stage: TaskCheckpoint["stage"], id: string): TaskCheckpoint {
  return { ...registeredTask(), stage, worktree: root, branch: `task/${id}` }
}

/** Exact substring occurrences; an empty needle would match everywhere and hide regressions. */
function occurrences(frame: string, substring: string): number {
  if (substring.length === 0) {
    throw new Error("Assertion substring must be non-empty")
  }
  return frame.split(substring).length - 1
}

/** Run a contiguous sequence of captured dashboard commands in order. */
function runCommands(harness: ReturnType<typeof dashboardHarness>, ids: string[]): void {
  for (const id of ids) {
    harness.run(id)
  }
}

/** The frame's global wave header columns and the W1 start offset they sit at. */
function waveHeaderGeometry(frame: string): { columns: string; w1Start: number } {
  const headerLine = required(
    frame.split("\n").find((line) => line.includes("W1") && line.includes("W2")),
    "frame split n find line line includes W1 line includes W2",
  )
  const w1Start = headerLine.indexOf("W1")
  return { columns: headerLine.slice(w1Start), w1Start }
}

/** Start offset of W1 on the frame line that carries the given wave columns. */
function waveHeaderStart(frame: string, columns: string): number {
  return required(
    frame.split("\n").find((line) => line.includes(columns)),
    "frame split n find line line includes columns",
  ).indexOf("W1")
}

/** Task packets whose cross-group dependencies exercise independent workstream toggles. */
function togglePackets(): string[] {
  return [
    packet("b", "Base", "todo", { workstream: "B" }),
    packet("a", "After", "done", { dependencies: ["b"], workstream: "a" }),
    packet("u", "Missing", "todo", { dependencies: ["absent"], workstream: "B" }),
  ]
}

test("dashboard markdown renders using the active OpenTUI runtime", async () => {
  const plan = await fixture()
  const harness = await renderDashboard()
  const frame = await waitFrame("Build the widget")
  expect(frame).toContain("Widget")
  expect(frame).toContain(SLUG)
  for (const absent of ["Tasks", SUBTITLE, "W1", "No task packets found."]) {
    expect(frame).not.toContain(absent)
  }
  for (const value of [
    "Plan:",
    "Status: todo",
    "Execution:",
    "Progress:",
    "Ready",
    "Outcome:",
    "Visible",
    "Scope",
  ]) {
    expect(frame).toContain(value)
  }
  expect(frame).toContain(FOOTER)
  await writeFile(join(plan, "PLAN.md"), " \n")
  await writeFile(join(plan, "STATUS.md"), "")
  harness.tick()
  const fallback = await waitFrame(
    ["No PLAN.md available.", "Status: —", "Progress: —"],
    "Outcome:",
  )
  expect(fallback).toContain("Execution: not started")
  expect(fallback).not.toContain("Widget")
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("plan.next")
  harness.run("plan.next")
  const emptyFile = await waitFrame("This file is empty.", "Scope")
  expect(emptyFile).not.toContain(SUBTITLE)
  expect(emptyFile).not.toContain("Execution:")
})

test("unreadable plan documents are named in the detail and never shown as empty", async () => {
  await fixture()
  const cause = "EACCES: permission denied"
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      readError: `plan files unreadable: PLAN.md: ${cause}`,
      files: plan.files.map((document) => {
        if (document.path === "PLAN.md") {
          return { ...document, content: "", unreadable: cause }
        }
        return document
      }),
    })),
  )
  const harness = await renderDashboard()
  const detail = await waitFrame("Unreadable: plan files unreadable: PLAN.md")
  expect(detail).toContain("Execution: not started · plan files unreadable")
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("plan.next")
  const file = await waitFrame(`This file could not be read: ${cause}`)
  expect(file).not.toContain("This file is empty.")
})

test("Timeline first child renders six glyphs and waves without overview content", async () => {
  await fixture([
    packet("a", "Alpha", "todo"),
    packet("b", "Beta", "in_progress", { dependencies: ["a"] }),
    packet("c", "Gamma", "in_review", { dependencies: ["b"] }),
    packet("d", "Delta", "done", { dependencies: ["c"] }),
    packet("e", "Epsilon", "failed", { dependencies: ["d"] }),
    packet("f", "Zeta", "invalid", { dependencies: ["e"] }),
  ])
  const harness = await renderDashboard()
  const overview = await waitFrame("Build the widget")
  for (const absent of ["Tasks", SUBTITLE, "W1", "No task packets found."]) {
    expect(overview).not.toContain(absent)
  }
  selectTimeline(harness)
  const frame = await waitFrame([SUBTITLE, "f: Zeta"], "Outcome:")
  const ordered = [
    "Timeline",
    SUBTITLE,
    "W1",
    "W2",
    "W3",
    "W4",
    "W5",
    "W6",
    "a: Alpha",
    "b: Beta",
    "c: Gamma",
    "d: Delta",
    "e: Epsilon",
    "f: Zeta",
  ]
  let previous = -1
  for (const value of ordered) {
    const position = frame.indexOf(value, previous + 1)
    expect(position).toBeGreaterThan(previous)
    previous = position
  }
  for (const absent of ["Scope", "Build the widget", "Outcome:", "Execution:", "Progress:"]) {
    expect(frame).not.toContain(absent)
  }
  expect(frame.indexOf("Timeline")).toBeLessThan(frame.indexOf("PLAN.md"))
  expect(frame).toContain("6 tasks")
  expect(occurrences(frame, "Timeline")).toBe(FLAT_TIMELINE_OCCURRENCES)
  for (const glyph of ["░", "▓", "▒", "█", "×", "?"]) {
    expect(frame).toContain(glyph)
  }
  for (const label of ["a: Alpha", "b: Beta", "c: Gamma", "d: Delta", "e: Epsilon", "f: Zeta"]) {
    expect(occurrences(frame, label)).toBe(1)
  }
})

test("panel width reactively changes chart to compact without new state", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const [width, setWidth] = createSignal(WIDE_WIDTH)
  const harness = await renderDashboard(WIDE_WIDTH, width)
  selectTimeline(harness)
  expect(await waitFrame(SUBTITLE)).toContain("W1")
  setWidth(NARROW_WIDTH)
  const frame = await waitFrame("W2 · b: Bee [✓ done]")
  expect(occurrences(frame, "W1 · a: Ash [○ todo]")).toBe(1)
  expect(occurrences(frame, "W2 · b: Bee [✓ done]")).toBe(1)
  expect(frame).toContain(SUBTITLE)
})

test("captured dashboard poll updates a rewritten checkpoint stage", async () => {
  await fixture([packet("a", "Ash"), packet("d", "Done", "done")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  const checkpoint = (stage: TaskCheckpoint["stage"]) =>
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
        a: checkpointTask(stage, "a"),
        d: checkpointTask(stage, "d"),
      },
    } satisfies Checkpoint)
  await writeFile(join(directory, "state.json"), checkpoint("develop"))
  const harness = await renderDashboard()
  selectTimeline(harness)
  expect(await waitFrame("a: Ash (develop)")).toContain("▓")
  await writeFile(join(directory, "state.json"), checkpoint("review"))
  harness.tick()
  const frame = await waitFrame(["a: Ash (review)", "d: Done (review)"])
  expect(occurrences(frame, "a: Ash (review)")).toBe(1)
  expect(frame).toContain("▒")
  expect(frame).not.toContain("a: Ash (develop)")
  // A published done status remains authoritative even while the checkpoint says review.
  expect(frame).toContain("█")
  expect(occurrences(frame, "d: Done (review)")).toBe(1)
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // First task.
  await waitFrame(["◇ review (review)", "✓ done (review)", "Packet body Ash"])
  await writeFile(join(directory, "state.json"), checkpoint("failed"))
  harness.tick()
  await waitFrame(["✗ failed (failed)", "✓ done (failed)"], "◇ review (review)")
})

test("all unresolved occurrences retain distinct labels and exact reason markers", async () => {
  await fixture([
    packet("d", "First"),
    packet("d", "Second"),
    packet("u", "Missing", "todo", { dependencies: ["absent"] }),
    packet("c", "Loop", "todo", { dependencies: ["c"] }),
    packet("a", "Ambiguous", "todo", { dependencies: ["d"] }),
    packet("t", "Blocked", "todo", { dependencies: ["u"] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("! upstream-unresolved · t: Blocked [○ todo]")
  expect(occurrences(frame, "Unresolved")).toBe(1)
  for (const line of [
    "! duplicate-id · d: First [○ todo]",
    "! duplicate-id · d: Second [○ todo]",
    "! unknown-dependency · u: Missing [○ todo]",
    "! cycle, upstream-unresolved · c: Loop [○ todo]",
    "! ambiguous-dependency · a: Ambiguous [○ todo]",
    "! upstream-unresolved · t: Blocked [○ todo]",
  ]) {
    expect(occurrences(frame, line)).toBe(1)
  }
})

test("broken YAML retains filename-stem id and filename title", async () => {
  await fixture(["---\nid: [broken\n---\nBroken packet.\n"])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("0-packet: 0-packet.md")
  expect(occurrences(frame, "0-packet: 0-packet.md")).toBe(1)
  expect(frame).toContain("?")
})

test("expanded plan document and packet remain file-only Markdown", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  selectTimeline(harness)
  await waitFrame(SUBTITLE)
  harness.run("plan.next")
  harness.run("plan.next")
  let frame = await waitFrame("Build the widget", "Outcome:")
  expect(frame).toContain("Build the widget")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
  expect(frame).not.toContain("Scope")
  expect(frame).not.toContain("Execution:")
  harness.run("plan.previous") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // Task packet.
  frame = await waitFrame("Packet body Ash.")
  expect(frame).toContain("tasks/0-packet.md")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
  expect(frame).not.toContain("Scope")
  expect(frame).not.toContain("Execution:")
})

test("compact panel at width 40 retains each wrapped row segment once", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const harness = await renderDashboard(NARROW_WIDTH)
  selectTimeline(harness)
  // The preserved sidebar and padding leave nine detail columns.
  const segments = ["W1 · a:", "Ash", "todo]", "W2 · b:", "Bee", "done]"]
  const frame = await waitFrame(segments)
  for (const segment of segments) {
    expect(occurrences(frame, segment)).toBe(1)
  }
  expect(frame).not.toContain(SUBTITLE)
})

test("compact panel at width 55 retains all four dependency rows once", async () => {
  await fixture([
    packet("a", "Ash"),
    packet("b", "Bee", "done", { dependencies: ["a"] }),
    packet("c", "Cat", "failed", { dependencies: ["b"] }),
    packet("d", "Dew", "todo", { dependencies: ["c"] }),
  ])
  const harness = await renderDashboard(COMPACT_WIDTH)
  selectTimeline(harness)
  // Four waves require 25 chart columns; the real detail viewport has only 24.
  const rows = [
    "W1 · a: Ash [○ todo]",
    "W2 · b: Bee [✓ done]",
    "W3 · c: Cat [✗ failed]",
    "W4 · d: Dew [○ todo]",
  ]
  const frame = await waitFrame(rows)
  for (const row of rows) {
    expect(occurrences(frame, row)).toBe(1)
  }
  expect(frame).not.toContain(SUBTITLE)
})

test("the ungrouped timeline header stays whole in a 55-column terminal", async () => {
  await fixture([packet("a", "Ash", "todo", { workstream: "B" }), packet("b", "Bee")])
  const harness = await renderDashboard(COMPACT_WIDTH)
  selectTimeline(harness)
  const frame = await waitFrame(`▾ ${TIMELINE_UNGROUPED_LABEL} · 1 task`)
  expect(occurrences(frame, `▾ ${TIMELINE_UNGROUPED_LABEL} · 1 task`)).toBe(1)
})

test("terminal width 24 preserves sidebar clipping without a detail viewport or crash", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const harness = await renderDashboard(SMALLEST_WIDTH)
  selectTimeline(harness)
  const frame = await waitFrame([SLUG, "todo", "↑↓ navigate"])
  expect(occurrences(frame, SLUG)).toBe(1)
  // The preserved 28-column sidebar exceeds the terminal; no detail content can fit.
  for (const detail of ["Outcome:", SUBTITLE, "W1", "W2", "Ash", "Bee", "Scope"]) {
    expect(frame).not.toContain(detail)
  }
})

test("grouped Timeline preserves deterministic headers and unresolved occurrences", async () => {
  await fixture([
    packet("z", "Later", "done", { dependencies: ["b"], workstream: "a" }),
    packet("b", "Base", "todo", { workstream: "B" }),
    packet("d", "First", "todo", { workstream: "B" }),
    packet("d", "Second", "todo", { workstream: "a" }),
    packet("u", "Missing", "todo", { dependencies: ["absent"], workstream: "B" }),
    packet("c", "Loop", "todo", { dependencies: ["c"], workstream: "a" }),
    packet("a", "Ambiguous", "todo", { dependencies: ["d"], workstream: "a" }),
    packet("t", "Blocked", "todo", { dependencies: ["u"] }),
    packet("f", "Fallback", "todo", { dependencies: ["z"] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("f: Fallback")
  let previous = -1
  for (const value of GROUPED_TIMELINE_ORDER) {
    const index = frame.indexOf(value, previous + 1)
    expect(index).toBeGreaterThan(previous)
    previous = index
  }
  expect(occurrences(frame, "Unresolved")).toBe(GROUPED_UNRESOLVED_COUNT)
  for (const label of [
    "b: Base",
    "z: Later",
    "d: First",
    "d: Second",
    "u: Missing",
    "c: Loop",
    "a: Ambiguous",
    "f: Fallback",
    "t: Blocked",
  ]) {
    expect(occurrences(frame, label)).toBe(1)
  }
})

test("timeline arrows navigate rows, open task details, and collapse back to the sidebar", async () => {
  await fixture(togglePackets())
  const harness = await renderDashboard()
  selectTimeline(harness)
  let frame = await waitFrame(["b: Base", "a: After", "! unknown-dependency · u: Missing"])
  const { columns: waveColumns, w1Start } = waveHeaderGeometry(frame)
  // Right enters the timeline and repeated right only expands its first group.
  runCommands(harness, ["tree.expand.right", "tree.expand.enter"])
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBe("▾ B · 2 tasks")
  harness.run("tree.collapse")
  frame = await waitFrame("▸ B · 2 tasks", "b: Base")
  expect(frame).not.toContain("u: Missing")
  expect(occurrences(frame, "a: After")).toBe(1)
  expect(frame).not.toContain("Workstream")
  expect(frame).toContain(waveColumns)
  expect(waveHeaderStart(frame, waveColumns)).toBe(w1Start)
  harness.run("tree.expand.enter")
  frame = await waitFrame(["▾ B · 2 tasks", "b: Base", "! unknown-dependency · u: Missing"])
  expect(occurrences(frame, "b: Base")).toBe(1)
  expect(occurrences(frame, "u: Missing")).toBe(1)
  // Down skips subtitle and wave headings and selects the first actual task.
  runCommands(harness, ["plan.next", "tree.expand.right"])
  await waitFrame(["tasks/0-packet.md", "Packet body Base"], SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("b: Base", "Packet body Base")
  expect(selectedTimelineText()).toContain("b: Base")
  // Left on a task collapses its workstream and selects the parent header.
  harness.run("tree.collapse")
  await waitFrame("▸ B · 2 tasks", "b: Base")
  expect(selectedTimelineText()).toBe("▸ B · 2 tasks")
  harness.run("tree.collapse")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("tree.expand.right")
  harness.run("plan.next")
  harness.run("tree.collapse")
  frame = await waitFrame("▸ a · 1 task", "a: After")
  expect(frame).not.toContain("b: Base")
  harness.run("tree.collapse") // Already-collapsed workstream returns to the sidebar.
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("Build the widget", SUBTITLE)
})

test("same-named workstreams stay isolated across plans and refresh", async () => {
  const secondSlug = "0000-other"
  await fixture([packet("a", "Original", "todo", { workstream: "Shared" })])
  const other = await addPlan([packet("b", "Other", "todo", { workstream: "Shared" })], secondSlug)
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  harness.run("tree.collapse")
  await waitFrame("▸ Shared · 1 task", "a: Original")
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  harness.run("tree.collapse") // Collapse original plan.
  harness.run("plan.next")
  selectTimeline(harness)
  let frame = await waitFrame(["▾ Shared · 1 task", "b: Other"])
  expect(occurrences(frame, "b: Other")).toBe(1)
  await writeFile(join(other, "STATUS.md"), "# Plan 0000 — Widget\n- **Status:** Refreshed.\n")
  harness.tick()
  frame = await waitFrame(["Refreshed", "b: Other"])
  expect(frame).toContain("▾ Shared · 1 task")
  harness.run("tree.collapse")
  harness.run("plan.previous")
  selectTimeline(harness)
  frame = await waitFrame("▸ Shared · 1 task", "a: Original")
  harness.run("tree.expand.right")
  harness.run("tree.expand.enter")
  frame = await waitFrame("a: Original")
  expect(occurrences(frame, "a: Original")).toBe(1)
})

test("workstream rows stay in the timeline rather than duplicating in the sidebar", async () => {
  await fixture([
    packet("x", "One", "todo", { workstream: LONG_WORKSTREAMS[0] }),
    packet("y", "Two", "todo", { workstream: LONG_WORKSTREAMS[1] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  const expectedNames = LONG_WORKSTREAMS.map((raw) => truncateLabel(raw, GROUP_LABEL_LIMIT))
  expect(new Set(expectedNames).size).toBe(LONG_WORKSTREAMS.length)
  const frame = await waitFrame(expectedNames)
  for (const expected of expectedNames) {
    expect(occurrences(frame, expected)).toBe(1)
  }
  expect(frame).not.toContain("Workstream")
  expect(occurrences(frame, "2 tasks")).toBe(2)
})

test("empty plan Timeline shows the exact empty message", async () => {
  await fixture()
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("No task packets found.", "Outcome:")
  expect(frame.indexOf("Timeline")).toBeLessThan(frame.indexOf("No task packets found."))
  expect(occurrences(frame, "No task packets found.")).toBe(1)
  for (const absent of [SUBTITLE, "W1", "Scope", "Outcome:", "Execution:", "Build the widget"]) {
    expect(frame).not.toContain(absent)
  }
  expect(frame).toContain("0 tasks")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  harness.run("plan.previous")
  harness.run("tree.collapse")
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", "No task packets found.")
})

test("flat timeline focuses only task rows and opens the exact duplicate-ID packet", async () => {
  await fixture([packet("same", "First"), packet("same", "Second")])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  await waitFrame("same: First")
  expect(selectedTimelineText()).toContain("same: First")
  harness.run("plan.previous")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toContain("same: Second")
  harness.run("tree.expand.right")
  await waitFrame(["tasks/1-packet.md", "Packet body Second"], "Packet body First")
  expect(harness.enabled("plan.next")).toBe(false)
  harness.run("tree.collapse")
  await waitFrame("same: Second", "Packet body Second")
  expect(selectedTimelineText()).toContain("same: Second")
  harness.run("tree.collapse")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", "same: Second")
})

test("timeline selection scrolls into view and survives task detail navigation", async () => {
  const rowCount = 80
  await fixture(Array.from({ length: rowCount }, (_, index) => packet(`t${index}`, `Row ${index}`)))
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  // Up wraps directly to the final selectable task, not a chart heading.
  harness.run("plan.previous")
  await waitFrame("t9: Row 9")
  expect(selectedTimelineText()).toContain("t9: Row 9")
  harness.run("tree.expand.right")
  await waitFrame("Packet body Row 9", SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("t9: Row 9", "Packet body Row 9")
  expect(selectedTimelineText()).toContain("t9: Row 9")
})

test("run and stop availability follows the owner from every tree row kind", async () => {
  await fixture([packet("a", "Ash", "todo", { workstream: "Shared" })])
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, true)
  function assertAvailability(stop: boolean) {
    expect(harness.enabled("run")).toBe(true)
    expect(harness.enabled("stop")).toBe(stop)
  }
  // Plan, Timeline, workstream, file, then back to the plan.
  assertAvailability(false)
  selectTimeline(harness)
  assertAvailability(false)
  harness.run("tree.expand.right")
  harness.run("plan.next")
  assertAvailability(false)
  harness.run("plan.next")
  assertAvailability(false)
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      slug: SLUG,
      phase: "running",
      [INVOKING_SESSION_ID_KEY]: "running-session",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {},
    } satisfies Checkpoint),
  )
  await writeFile(join(directory, "run.lock"), "running-session")
  harness.tick()
  await waitFrame("Execution: running")
  assertAvailability(true)
  selectTimeline(harness)
  assertAvailability(true)
  harness.run("plan.next") // Timeline expansion survives the plan collapse.
  assertAvailability(true)
  harness.run("plan.next")
  assertAvailability(true)
})

test("a live run with an unreadable checkpoint names the unreadable record, never a healthy run", async () => {
  await fixture([packet("a", "Ash")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "state.json"), "{not json")
  // A fresh lock without a parsable owner pid reads as live.
  await writeFile(join(directory, "run.lock"), "running-session")
  await renderDashboard()
  const frame = await waitFrame("Execution: running · checkpoint unreadable:")
  expect(frame).toContain("checkpoint unreadable: the checkpoint is invalid")
  expect(frame).toContain("running · checkpoint unreadable")
})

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
  await waitFrame("Execution: stopped · checkpoint gone · unreadable: task packets unreadable")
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
  await waitFrame("▶ processing (develop) · 3m 12s · 12.3k tok")
})

const RUN_ELAPSED_MS = 192_000
const RUN_TOKENS = { input: 10_000, output: 2000, reasoning: 0, cacheRead: 300, cacheWrite: 0 }

/** Let pending promise callbacks and a few render frames run. */
async function settle(frames = 10, frame = 0): Promise<void> {
  if (frame >= frames) {
    return
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  await setup?.renderOnce()
  return settle(frames, frame + 1)
}

/**
 * Render frames until `done` holds, for actions awaiting real filesystem I/O
 * whose latency a fixed frame count cannot bound under a loaded test run.
 */
async function settleUntil(done: () => boolean, frame = 0): Promise<void> {
  if (done()) {
    return
  }
  if (frame >= MAX_FRAMES) {
    throw new Error("Dashboard action did not settle")
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  await setup?.renderOnce()
  return settleUntil(done, frame + 1)
}

/** Host services consumed by run admission, recording each command sent to a session. */
function runServices(harness: ReturnType<typeof dashboardHarness>): unknown[] {
  const sent: unknown[] = []
  Object.assign(harness.context.data.session, { get: () => undefined })
  Object.assign(harness.context, {
    client: {
      session: {
        create: () => Promise.resolve({ id: "run-session" }),
        command: (input: unknown) => {
          sent.push(input)
          return Promise.resolve()
        },
      },
    },
  })
  Object.assign(harness.context.ui, {
    model: { current: () => ({ [PROVIDER_ID_KEY]: "provider", [MODEL_ID_KEY]: "model" }) },
    tabs: { enabled: () => false },
    toast: { show: () => undefined },
  })
  return sent
}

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
  const dashboardModule = await import("../src/dashboard.ts")
  const plans = await dashboardModule.loadDashboardPlans(root)
  const stale = Promise.withResolvers<typeof plans>()
  const fresh = Promise.withResolvers<typeof plans>()
  const load = spyOn(dashboardModule, "loadDashboardPlans")
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  harness.tick()
  // A poll while a load is in flight is skipped rather than piling up.
  harness.tick()
  harness.run("refresh")
  expect(load).toHaveBeenCalledTimes(2)
  fresh.resolve(plans.map((plan) => ({ ...plan, status: "Fresh status" })))
  await waitFrame("Status: Fresh status")
  stale.resolve(plans.map((plan) => ({ ...plan, status: "Stale status" })))
  await settle()
  const frame = setup?.captureCharFrame() ?? ""
  expect(frame).toContain("Status: Fresh status")
  expect(frame).not.toContain("Stale status")
})

test("a failed reload after a loaded snapshot is flagged in the header until a reload succeeds", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  expect(setup?.captureCharFrame() ?? "").not.toContain("refresh failed")
  const dashboardModule = await import("../src/dashboard.ts")
  const load = spyOn(dashboardModule, "loadDashboardPlans").mockRejectedValueOnce(
    new Error("plans unreadable"),
  )
  harness.run("refresh")
  await waitFrame("refresh failed: plans unreadable")
  const header = (setup?.captureCharFrame() ?? "").split("\n")[0] ?? ""
  expect(header).toContain("Makina")
  expect(header).toContain("refresh failed: plans unreadable")
  // The stale snapshot stays visible, and the failure is not repeated in the detail.
  const frame = setup?.captureCharFrame() ?? ""
  expect(frame).toContain("0001-widget")
  expect(frame.split("refresh failed").length - 1).toBe(1)
  load.mockRestore()
  harness.run("refresh")
  expect(await waitFrame("0001-widget", "refresh failed")).not.toContain("refresh failed")
})

/** Host services for run admission that also record toasts and gate session creation. */
function recordingRunServices(
  harness: ReturnType<typeof dashboardHarness>,
  create: () => Promise<{ id: string }> = () => Promise.resolve({ id: "run-session" }),
) {
  const sent = runServices(harness)
  const toasts: { title?: string; message: string }[] = []
  const created = mock(create)
  Object.assign(harness.context.client.session, { create: created })
  Object.assign(harness.context.ui, {
    toast: {
      show: (toast: { title?: string; message: string }) => {
        toasts.push(toast)
      },
    },
  })
  return { sent, toasts, created }
}

/** Serve `plans` (derived from the real fixture snapshot) for every dashboard load. */
async function servePlans(
  derive: (
    plans: Awaited<ReturnType<typeof import("../src/dashboard.ts").loadDashboardPlans>>,
  ) => unknown[],
) {
  const dashboardModule = await import("../src/dashboard.ts")
  const plans = await dashboardModule.loadDashboardPlans(root)
  spyOn(dashboardModule, "loadDashboardPlans").mockImplementation(() =>
    Promise.resolve(derive(plans) as typeof plans),
  )
}

test("dashboard keys are base-mode bindings that go quiet while a host dialog is modal", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  for (const id of ["run", "stop", "refresh", "close.q", "close.escape", "tree.collapse", "pane"]) {
    expect(harness.reachable(id, "base")).toBe(true)
    expect(harness.reachable(id, "modal")).toBe(false)
  }
})

test("two quick run presses create exactly one run session", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const pending = Promise.withResolvers<{ id: string }>()
  const services = recordingRunServices(harness, () => pending.promise)
  harness.run("run")
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.toasts).toEqual([
    expect.objectContaining({ title: "Makina run already requested" }),
  ])
  pending.resolve({ id: "run-session" })
  await settle()
  expect(services.sent).toEqual([
    expect.objectContaining({ name: IMPLEMENT_COMMAND_NAME, text: SLUG }),
  ])
  expect(services.toasts.at(-1)?.title).toBe("Makina run requested")
  expect(services.toasts.at(-1)?.message).toStartWith(`Sent /${IMPLEMENT_COMMAND_NAME} ${SLUG}`)
  // The sent command is still being admitted, so the plan does not show the run yet.
  services.created.mockImplementation(() => Promise.resolve({ id: "run-session" }))
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toHaveLength(1)
})

test("a UI failure after the run command was sent keeps the admission guard in place", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, {
    tabs: {
      enabled: () => true,
      focus: () => {
        throw new Error("tab focus failed")
      },
    },
  })
  harness.run("run")
  await settle()
  expect(services.sent).toEqual([
    expect.objectContaining({ name: IMPLEMENT_COMMAND_NAME, text: SLUG }),
  ])
  expect(services.toasts.at(-1)).toEqual(
    expect.objectContaining({
      title: "Makina run requested; follow-up UI failed",
      message: "tab focus failed",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  )
  // The command was sent, so a second press inside the admission window never sends another turn.
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toHaveLength(1)
  expect(services.toasts.at(-1)?.title).toBe("Makina run already requested")
})

test("a run request in flight lives in the reload-safe registry that every dashboard instance consults", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const admissions = reloadSafeRegistry(RUN_ADMISSIONS_REGISTRY, () => new Map<string, unknown>())
  admissions.clear()
  const pending = Promise.withResolvers<{ id: string }>()
  const services = recordingRunServices(harness, () => pending.promise)
  harness.run("run")
  await settle()
  expect(admissions.size).toBe(1)
  // A reloaded plugin instance shares only this registry, so its contents alone decide a duplicate.
  admissions.clear()
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(2)
  expect(services.toasts).toEqual([])
  pending.resolve({ id: "run-session" })
  await settle()
})

test("a failed run request releases the admission guard at once", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness, () => Promise.reject(new Error("host offline")))
  harness.run("run")
  await settle()
  expect(services.toasts.at(-1)).toEqual(
    expect.objectContaining({
      title: "Could not start Makina run",
      message: "host offline",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  )
  services.created.mockImplementation(() => Promise.resolve({ id: "run-session" }))
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(2)
  expect(services.sent).toEqual([expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" })])
})

test("an expired admission window reuses the recorded run session instead of creating one", async () => {
  await fixture([packet("a", "Ash")])
  // A fixed snapshot keeps each post-request reload within the settle frames, so the first
  // admission window is recorded before the clock moves past it.
  await servePlans((plans) => plans)
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  Object.assign(harness.context.data.session, {
    get: (id: string) => {
      if (id === "run-session") {
        return { id }
      }
    },
  })
  try {
    setSystemTime(Date.now() + RUN_ADMISSION_GRACE_MS + 1)
    harness.run("run")
    await settle()
  } finally {
    setSystemTime()
  }
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toEqual([
    expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" }),
    expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" }),
  ])
})

test("a checkpoint naming the requested session releases the admission guard", async () => {
  await fixture([packet("a", "Ash")])
  const [written, setWritten] = createSignal(false)
  await servePlans((plans) => {
    if (written()) {
      return plans.map((plan) => ({
        ...plan,
        execution: "failed",
        checkpoint: ownedCheckpoint("run-session"),
      }))
    }
    return plans
  })
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  setWritten(true)
  harness.tick()
  await waitFrame("Execution: failed")
  harness.run("run")
  await settle()
  expect(services.sent).toHaveLength(2)
})

test("a landed plan is refused without creating a session", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "complete" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: complete")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({ message: `${SLUG} has already landed.` }),
  ])
})

test("a staged copy sharing a published slug expands separately and names its approval", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => [
    ...plans,
    {
      ...required(plans[0], "plans 0"),
      staged: true,
      status: "Draft — staged",
      checkpoint: undefined,
    },
    {
      ...required(plans[0], "plans 0"),
      staged: true,
      planningBranch: "plans/widget",
      checkpoint: undefined,
    },
  ])
  const harness = await renderDashboard()
  let frame = await waitFrame([`${SLUG} · draft`, `${SLUG} · pending`])
  harness.run("tree.expand.right")
  frame = await waitFrame("Timeline")
  expect(occurrences(frame, "Timeline")).toBe(1)
  expect(frame).toContain(`▸ ${SLUG} · draft`)
  const services = recordingRunServices(harness)
  harness.run("tree.collapse")
  harness.run("plan.next")
  harness.run("run")
  harness.run("plan.next")
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.toasts.map((toast) => toast.message)).toEqual([
    `Legacy draft pending approval: run /${APPROVE_COMMAND_NAME} legacy/${SLUG}`,
    `Pending approval: run /${APPROVE_COMMAND_NAME} plans/widget`,
  ])
})

test("an unreadable-record stand-in is labeled invalid, never as a draft, and refuses to run", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans(() => [
    {
      slug: "plans/planning-records",
      title: "Planning records unreadable",
      status: "Unreadable planning records",
      progress: "—",
      outcome: "—",
      scope: "",
      tasks: [],
      files: [],
      staged: true,
      invalidRecord: true,
      checkpointError: "planning records unreadable: ENOTDIR",
      execution: "failed",
    },
  ])
  const ready = "plans/planning-records · invalid"
  const harness = await renderDashboard(WIDE_WIDTH, undefined, false, ready)
  const frame = await waitFrame(ready)
  expect(frame).not.toContain("· draft")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.toasts.map((toast) => toast.message)).toEqual([
    "Not runnable: planning records unreadable: ENOTDIR",
  ])
})

const SIDEBAR_GEOMETRY_WIDTHS = [
  NARROW_WIDTH,
  COMPACT_WIDTH,
  SIDEBAR_MIN_CLAMP_WIDTH,
  SIDEBAR_MID_WIDTH,
  SIDEBAR_RATIO_WIDTH,
  WIDE_WIDTH,
]
const OVERFLOWING_ROWS = 80

for (const width of SIDEBAR_GEOMETRY_WIDTHS) {
  test(`sidebar renders at its computed width and detail content spans exactly the computed detail width at width ${width}`, async () => {
    await fixture(
      Array.from({ length: OVERFLOWING_ROWS }, (_, index) => packet(`t${index}`, `Row ${index}`)),
    )
    const harness = await renderDashboard(width)
    selectTimeline(harness)
    await waitFrame("t0:")
    const sidebar = setup?.renderer.root.findDescendantById(DASHBOARD_SIDEBAR_ID)
    const detail = setup?.renderer.root.findDescendantById(DASHBOARD_DETAIL_ID)
    expect(sidebar?.width).toBe(dashboardSidebarWidth(width))
    if (!(detail instanceof ScrollBoxRenderable)) {
      throw new Error("Missing detail scrollbox")
    }
    // Full-width markdown spans exactly the columns the timeline is laid out for, so the
    // layout's detail padding matches the pane's rendered padding and scrollbar.
    const markdown = detail.content
      .getChildren()
      .filter((child) => child instanceof MarkdownRenderable)
    expect(markdown.length).toBeGreaterThan(0)
    for (const child of markdown) {
      expect(child.width).toBe(detailContentWidth(width))
    }
  })
}

/** A checkpoint owned by the session that issued an earlier run of the fixture plan. */
function ownedCheckpoint(invokingSessionId: string): Checkpoint {
  return {
    slug: SLUG,
    phase: "stopped",
    [INVOKING_SESSION_ID_KEY]: invokingSessionId,
    planDir: join(root, "docs/plans", SLUG),
    baseBranch: DEFAULT_BASE_BRANCH,
    base: FIXTURE_BASE_OID,
    planBranch: "plan/widget",
    integrationWorktree: root,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
}

test("a fresh run creates a child session pinned to the selected model and steers the command", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, {
    model: {
      current: () => ({ [PROVIDER_ID_KEY]: "provider", [MODEL_ID_KEY]: "model", variant: "high" }),
    },
  })
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.created.mock.calls[0] as unknown[]).toEqual([
    {
      [PARENT_ID_KEY]: "dashboard",
      title: `[makina] run ${SLUG}`,
      location: { directory: root },
      model: { [PROVIDER_ID_KEY]: "provider", id: "model", variant: "high" },
    },
  ])
  expect(services.sent).toEqual([
    {
      [SESSION_ID_FIELD]: "run-session",
      name: IMPLEMENT_COMMAND_NAME,
      text: SLUG,
      delivery: "steer",
    },
  ])
})

test("a resumed run reuses the checkpoint's session and queues behind its running turn", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      execution: "stopped",
      checkpoint: ownedCheckpoint("running-session"),
    })),
  )
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, true)
  await waitFrame("Execution: stopped")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.data.session, {
    get: (id: string) => {
      if (id === "running-session") {
        return { id }
      }
    },
  })
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([
    {
      [SESSION_ID_FIELD]: "running-session",
      name: IMPLEMENT_COMMAND_NAME,
      text: SLUG,
      delivery: "queue",
    },
  ])
  expect(services.toasts.at(-1)?.message).toStartWith(`Queued /${IMPLEMENT_COMMAND_NAME} ${SLUG}`)
})

test("a resumed plan's existing checkpoint does not release the admission guard", async () => {
  await fixture([packet("a", "Ash")])
  const reused = ownedCheckpoint("reused-session")
  await servePlans((plans) =>
    plans.map((plan) => ({ ...plan, execution: "stopped", checkpoint: reused })),
  )
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, true)
  await waitFrame("Execution: stopped")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.data.session, {
    get: (id: string) => {
      if (id === "reused-session") {
        return { id }
      }
    },
  })
  harness.run("run")
  await settle()
  harness.run("run")
  await settle()
  expect(services.sent).toEqual([expect.objectContaining({ [SESSION_ID_FIELD]: "reused-session" })])
  expect(services.toasts.at(-1)?.title).toBe("Makina run already requested")
  // A newer checkpoint from the requested session shows the run was admitted
  // and has since settled, so a further press requests a new run.
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      execution: "failed",
      checkpoint: { ...reused, phase: "failed", updatedAt: reused.updatedAt + 1 },
    })),
  )
  harness.run("refresh")
  await waitFrame("Execution: failed")
  harness.run("run")
  await settle()
  expect(services.sent).toHaveLength(2)
})

test("a checkpoint whose session is gone gets a new model-pinned session instead", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      execution: "stopped",
      checkpoint: ownedCheckpoint("deleted-session"),
    })),
  )
  const harness = await renderDashboard()
  await waitFrame("Execution: stopped")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).toHaveBeenCalledTimes(1)
  expect(services.sent).toEqual([expect.objectContaining({ [SESSION_ID_FIELD]: "run-session" })])
})

test("a live run is refused without creating a session or sending a command", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({ message: `${SLUG} is already running.` }),
  ])
})

test("an unverified run lock is refused with its cause rather than claimed running", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({ ...plan, execution: "lock unverified", lockError: "corrupt lock" })),
  )
  const harness = await renderDashboard()
  await waitFrame("Execution: lock unverified")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Run lock unverified",
      message: `${SLUG} cannot start: corrupt lock`,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})

test("a run whose stop is pending is refused as stopping", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "stop requested" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: stop requested")
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.toasts).toEqual([
    expect.objectContaining({ message: `${SLUG} is stopping; wait for the stop to finish.` }),
  ])
})

test("a dashboard stop writes a marker attributed to the dashboard", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireLock(root, SLUG)
  try {
    harness.run("stop")
    await settleUntil(() => services.toasts.length > 0)
    expect(await stopRequestReason(root, SLUG)).toBe("stop requested from the dashboard")
    expect(services.toasts).toEqual([expect.objectContaining({ title: "Stop requested" })])
  } finally {
    await release()
  }
})

test("a run that finishes while the stop confirmation is open reports nothing to stop", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  const release = await acquireLock(root, SLUG)
  Object.assign(harness.context.ui, {
    dialog: {
      confirm: async () => {
        await release()
        return true
      },
    },
  })
  harness.run("stop")
  await settleUntil(() => services.toasts.length > 0)
  expect(await stopRequestReason(root, SLUG)).toBeUndefined()
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Nothing to stop",
      message: `${SLUG} already finished; nothing to stop.`,
      variant: "info",
    }),
  ])
})

test("a stop marker that cannot be written for a live run is reported as a failure", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) => plans.map((plan) => ({ ...plan, execution: "running" })))
  const harness = await renderDashboard()
  await waitFrame("Execution: running")
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { dialog: { confirm: () => Promise.resolve(true) } })
  const release = await acquireLock(root, SLUG)
  // A non-empty directory where the marker belongs makes the atomic rename fail.
  await mkdir(join(stopRequestPath(root, SLUG), "occupied"), { recursive: true })
  try {
    harness.run("stop")
    await settleUntil(() => services.toasts.length > 0)
    expect(services.toasts).toEqual([
      expect.objectContaining({
        title: "Could not request stop",
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      }),
    ])
  } finally {
    await release()
  }
})

test("a run without a selected model is refused rather than using a catalog default", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  const services = recordingRunServices(harness)
  Object.assign(harness.context.ui, { model: { current: () => undefined } })
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "Select a model first",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})

interface StoredSession {
  id: string
  [PARENT_ID_KEY]?: string
  location: { directory: string }
  metadata?: Record<string, unknown>
}

/**
 * A host store tuple whose save applies each mutation to the shared state, or,
 * when `saveError` is given, rejects every save without mutating it.
 */
function persistedStore<T>(
  state: T,
  saveError?: Error,
): [T, (mutation: (draft: T) => void) => Promise<void>] {
  return [
    state,
    (mutation) => {
      if (saveError) {
        return Promise.reject(saveError)
      }
      mutation(state)
      return Promise.resolve()
    },
  ]
}

/** Host session lookup that rejects unknown ids like a deleted session. */
function fetchSession(fetched: Record<string, StoredSession>) {
  return ({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<StoredSession> => {
    const session = fetched[sessionID]
    if (!session) {
      return Promise.reject(new Error(`unknown session ${sessionID}`))
    }
    return Promise.resolve(session)
  }
}

/** Host services for the dashboard open command, with persisted per-root session identity. */
function openHarness(options: {
  listed?: StoredSession[]
  stored?: Record<string, string>
  fetched?: Record<string, StoredSession>
  create?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Rejection of the persisted dashboard-session store's save, as a failing host storage would. */
  saveError?: Error
  /** False when the host cannot open the session panel in the current view. */
  panelOpens?: boolean
}) {
  const state = { byRoot: { ...options.stored } }
  const commands = new Map<string, () => void>()
  const opened = Promise.withResolvers<void>()
  const toasted = Promise.withResolvers<Record<string, unknown>>()
  const created = mock(
    options.create ??
      ((input: Record<string, unknown>) => Promise.resolve({ id: "created-dashboard", ...input })),
  )
  const focused: string[] = []
  const context = {
    location: { directory: root },
    data: {
      location: { default: () => ({ directory: root }) },
      session: { list: () => options.listed ?? [] },
    },
    storage: { store: () => persistedStore(state, options.saveError) },
    client: { session: { get: fetchSession(options.fetched ?? {}), create: created } },
    keymap: {
      layer: (factory: () => { commands: { id?: string; run?: () => void }[] }) => {
        for (const command of factory().commands) {
          if (command.id && command.run) {
            commands.set(command.id, command.run)
          }
        }
        return noop
      },
    },
    ui: {
      slot: () => noop,
      model: { current: () => ({ [PROVIDER_ID_KEY]: "provider", [MODEL_ID_KEY]: "model" }) },
      toast: {
        show: (toast: Record<string, unknown>) => {
          toasted.resolve(toast)
        },
      },
      tabs: {
        enabled: () => true,
        open: noop,
        focus: (id: string) => focused.push(id),
      },
      panel: {
        current: () => undefined,
        open: () => {
          opened.resolve()
          return options.panelOpens ?? true
        },
      },
    },
  } as unknown as TuiContext
  registerMakinaDashboard(context)
  return {
    async open() {
      commands.get("makina.dashboard.open")?.()
      await opened.promise
    },
    /** Run the open command and resolve with the first toast it shows. */
    openReporting() {
      commands.get("makina.dashboard.open")?.()
      return toasted.promise
    },
    state,
    created,
    focused,
  }
}

test("a failing dashboard open is reported instead of silently doing nothing", async () => {
  await fixture()
  const h = openHarness({ create: () => Promise.reject(new Error("host offline")) })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "host offline",
    variant: "error",
  })
  expect(h.focused).toEqual([])
})

test("a dashboard session store that cannot be saved is reported instead of silently doing nothing", async () => {
  await fixture()
  const h = openHarness({ saveError: new Error("storage unavailable") })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "storage unavailable",
    variant: "error",
  })
  expect(h.created).toHaveBeenCalledTimes(1)
  expect(h.focused).toEqual([])
})

test("a session panel the host cannot open in this view is reported as a warning", async () => {
  await fixture()
  const h = openHarness({ panelOpens: false })
  expect(await h.openReporting()).toEqual({
    title: "Could not open Makina",
    message: "The session panel is unavailable in this view.",
    variant: "warning",
  })
  expect(h.focused).toEqual(["created-dashboard"])
})

const DASHBOARD_TAG = { "makina.dashboard": true }

test("the dashboard tab reuses the stored tagged session for this checkout", async () => {
  await fixture()
  const h = openHarness({
    stored: { [root]: "stored-dashboard" },
    fetched: {
      "stored-dashboard": {
        id: "stored-dashboard",
        location: { directory: root },
        metadata: DASHBOARD_TAG,
      },
    },
  })
  await h.open()
  expect(h.created).not.toHaveBeenCalled()
  expect(h.focused).toEqual(["stored-dashboard"])
  expect(h.state.byRoot[root]).toBe("stored-dashboard")
})

test("the dashboard tab prefers a listed root dashboard session over the stored one", async () => {
  await fixture()
  const h = openHarness({
    listed: [
      { id: "child", [PARENT_ID_KEY]: "x", location: { directory: root }, metadata: DASHBOARD_TAG },
      { id: "listed-dashboard", location: { directory: root }, metadata: DASHBOARD_TAG },
    ],
    stored: { [root]: "stored-dashboard" },
  })
  await h.open()
  expect(h.created).not.toHaveBeenCalled()
  expect(h.focused).toEqual(["listed-dashboard"])
  expect(h.state.byRoot[root]).toBe("listed-dashboard")
})

const UNREUSABLE_STORED_SESSIONS: { label: string; session: (root: string) => StoredSession }[] = [
  {
    label: "from another checkout",
    session: (checkout) => ({
      id: "stored",
      location: { directory: join(checkout, "other") },
      metadata: DASHBOARD_TAG,
    }),
  },
  {
    label: "without the dashboard tag",
    session: (checkout) => ({ id: "stored", location: { directory: checkout } }),
  },
]

for (const candidate of UNREUSABLE_STORED_SESSIONS) {
  test(`a stored session ${candidate.label} is replaced by a new model-pinned dashboard session`, async () => {
    await fixture()
    const h = openHarness({
      stored: { [root]: "stored" },
      fetched: { stored: candidate.session(root) },
    })
    await h.open()
    expect(h.created).toHaveBeenCalledTimes(1)
    expect(h.created.mock.calls[0]?.[0]).toEqual({
      title: "Makina",
      location: { directory: root },
      metadata: DASHBOARD_TAG,
      model: { [PROVIDER_ID_KEY]: "provider", id: "model" },
    })
    expect(h.focused).toEqual(["created-dashboard"])
    expect(h.state.byRoot[root]).toBe("created-dashboard")
  })
}
