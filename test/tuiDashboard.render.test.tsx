import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { noop } from "../src/noop.ts"
import { MakinaDashboard } from "../src/tuiDashboard.tsx"
import type { Checkpoint, TaskCheckpoint } from "../src/types.ts"

const MAX_FRAMES = 2000
const POLL_INTERVAL_MS = 2000
const WIDE_WIDTH = 180
const FRAME_HEIGHT = 60
const NARROW_WIDTH = 40
const COMPACT_WIDTH = 55
const SMALLEST_WIDTH = 24
const SLUG = "0001-widget"
const ACCENT_HUE_STEP = 400
const SUBTITLE = "Dependency waves — logical order, not elapsed time"
const FOOTER =
  "↑↓ navigate · →/enter expand · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close"
let root = ""
let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose()
  setup = undefined
  mock.restore()
  if (root) await rm(root, { recursive: true, force: true })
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
  if (!setup) throw new Error("Missing renderer")
  const needles = typeof needle === "string" ? [needle] : needle
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if (needles.every((value) => frame.includes(value)) && !(absent && frame.includes(absent))) {
    return frame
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

function dashboardHarness() {
  let tick = noop
  const commands = new Map<string, () => unknown>()
  const originalSetInterval = globalThis.setInterval
  spyOn(globalThis, "setInterval").mockImplementation(
    new Proxy(originalSetInterval, {
      apply(target, receiver: unknown, args: unknown[]) {
        const [handler, interval, ...parameters] = args
        if (interval !== POLL_INTERVAL_MS) return Reflect.apply(target, receiver, args)
        tick = () => {
          if (typeof handler === "function") Reflect.apply(handler, receiver, parameters)
        }
        return Reflect.apply(target, receiver, [noop, interval])
      },
    }),
  )
  const layer: TuiContext["keymap"]["layer"] = (factory) => {
    for (const command of factory().commands ?? []) {
      // Inline commands without ids cannot be captured or run by id.
      if (command.id && command.run) commands.set(command.id, command.run)
    }
    return noop
  }
  // Only unused host services are omitted; every consumed theme token is checked above.
  const context = {
    theme: dashboardTokens(),
    keymap: { layer },
    data: { session: { status: () => "idle" } },
    ui: { format: { path: (path: string) => path } },
  } as unknown as TuiContext
  return {
    context,
    tick: () => tick(),
    run(id: string) {
      const command = commands.get(`makina.dashboard.${id}`)
      if (!command) throw new Error(`Missing command ${id}`)
      command()
    },
  }
}

async function fixture(packets: string[] = []) {
  const cache = process.env.TMPDIR ?? join(homedir(), ".cache")
  await mkdir(cache, { recursive: true })
  root = await mkdtemp(join(cache, "makina-dashboard-render-"))
  const plan = join(root, "docs/plans", SLUG)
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

function packet(id: string, title: string, status = "todo", dependencies: string[] = []) {
  return `---\nid: ${id}\ntitle: ${title}\nstatus: ${status}\ndepends_on: ${JSON.stringify(dependencies)}\n---\nPacket body ${title}.\n`
}

async function renderDashboard(width = WIDE_WIDTH, panelWidth = () => width) {
  const harness = dashboardHarness()
  setup = await testRender(
    () => (
      <MakinaDashboard
        root={root}
        sessionID="dashboard"
        panelWidth={panelWidth()}
        onClose={noop}
        context={harness.context}
      />
    ),
    { width, height: FRAME_HEIGHT },
  )
  await waitFrame(width <= NARROW_WIDTH ? SLUG : "Widget")
  return harness
}

/** Exact substring occurrences; an empty needle would match everywhere and hide regressions. */
function occurrences(frame: string, substring: string): number {
  if (substring.length === 0) throw new Error("Assertion substring must be non-empty")
  return frame.split(substring).length - 1
}

test("dashboard markdown renders using the active OpenTUI runtime", async () => {
  await fixture()
  await renderDashboard()
  const frame = await waitFrame("Build the widget")
  expect(frame).toContain("Widget")
  expect(frame).toContain(SLUG)
  expect(frame).toContain("No task packets found.")
  expect(frame).toContain(FOOTER)
})

test("dependency chain renders six glyphs and waves between metadata and Scope", async () => {
  await fixture([
    packet("a", "Alpha", "todo"),
    packet("b", "Beta", "in_progress", ["a"]),
    packet("c", "Gamma", "in_review", ["b"]),
    packet("d", "Delta", "done", ["c"]),
    packet("e", "Epsilon", "failed", ["d"]),
    packet("f", "Zeta", "invalid", ["e"]),
  ])
  await renderDashboard()
  const frame = await waitFrame("Build the widget")
  const ordered = [
    "Outcome:",
    "Tasks",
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
    "Scope",
    "Build the widget",
  ]
  let previous = -1
  for (const value of ordered) {
    const position = frame.indexOf(value, previous + 1)
    expect(position).toBeGreaterThan(previous)
    previous = position
  }
  for (const glyph of ["░", "▓", "▒", "█", "×", "?"]) expect(frame).toContain(glyph)
  for (const label of ["a: Alpha", "b: Beta", "c: Gamma", "d: Delta", "e: Epsilon", "f: Zeta"]) {
    expect(occurrences(frame, label)).toBe(1)
  }
})

test("panel width reactively changes chart to compact without new state", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", ["a"])])
  const [width, setWidth] = createSignal(WIDE_WIDTH)
  await renderDashboard(WIDE_WIDTH, width)
  expect(await waitFrame(SUBTITLE)).toContain("W1")
  setWidth(NARROW_WIDTH)
  const frame = await waitFrame("W2 · b: Bee [done]")
  expect(occurrences(frame, "W1 · a: Ash [todo]")).toBe(1)
  expect(frame).not.toContain(SUBTITLE)
})

test("captured dashboard poll updates a rewritten checkpoint stage", async () => {
  await fixture([packet("a", "Ash")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  const checkpoint = (stage: TaskCheckpoint["stage"]) =>
    JSON.stringify({
      slug: SLUG,
      phase: "running",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: "develop",
      base: "base-oid",
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {
        a: {
          stage,
          transientRetries: 0,
          gateAttempts: 0,
          reviewAttempts: 0,
          mergeAttempts: 0,
          worktree: root,
          branch: "task/a",
        },
      },
    } satisfies Checkpoint)
  await writeFile(join(directory, "state.json"), checkpoint("develop"))
  const harness = await renderDashboard()
  expect(await waitFrame("a: Ash (develop)")).toContain("▓")
  await writeFile(join(directory, "state.json"), checkpoint("review"))
  harness.tick()
  const frame = await waitFrame("a: Ash (review)")
  expect(occurrences(frame, "a: Ash (review)")).toBe(1)
  expect(frame).toContain("▒")
  expect(frame).not.toContain("a: Ash (develop)")
})

test("all unresolved occurrences retain distinct labels and exact reason markers", async () => {
  await fixture([
    packet("d", "First"),
    packet("d", "Second"),
    packet("u", "Missing", "todo", ["absent"]),
    packet("c", "Loop", "todo", ["c"]),
    packet("a", "Ambiguous", "todo", ["d"]),
    packet("t", "Blocked", "todo", ["u"]),
  ])
  await renderDashboard()
  const frame = await waitFrame("Build the widget")
  expect(occurrences(frame, "Unresolved")).toBe(1)
  for (const line of [
    "! duplicate-id · d: First [todo]",
    "! duplicate-id · d: Second [todo]",
    "! unknown-dependency · u: Missing [todo]",
    "! cycle, upstream-unresolved · c: Loop [todo]",
    "! ambiguous-dependency · a: Ambiguous [todo]",
    "! upstream-unresolved · t: Blocked [todo]",
  ]) {
    expect(occurrences(frame, line)).toBe(1)
  }
})

test("broken YAML retains filename-stem id and filename title", async () => {
  await fixture(["---\nid: [broken\n---\nBroken packet.\n"])
  await renderDashboard()
  const frame = await waitFrame("Build the widget")
  expect(occurrences(frame, "0-packet: 0-packet.md")).toBe(1)
  expect(frame).toContain("?")
})

test("expanded plan document and packet remain file-only Markdown", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  await waitFrame(SUBTITLE)
  harness.run("tree.expand.right")
  harness.run("plan.next")
  let frame = await waitFrame("Build the widget", "Outcome:")
  expect(frame).toContain("Build the widget")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
  harness.run("plan.next")
  harness.run("plan.next")
  frame = await waitFrame("Packet body Ash.")
  expect(frame).toContain("tasks/0-packet.md")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
})

test("compact panel at width 40 retains each wrapped row segment once", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", ["a"])])
  await renderDashboard(NARROW_WIDTH)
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
    packet("b", "Bee", "done", ["a"]),
    packet("c", "Cat", "failed", ["b"]),
    packet("d", "Dew", "todo", ["c"]),
  ])
  await renderDashboard(COMPACT_WIDTH)
  // Four waves require 25 chart columns; the real detail viewport has only 24.
  const rows = [
    "W1 · a: Ash [todo]",
    "W2 · b: Bee [done]",
    "W3 · c: Cat [failed]",
    "W4 · d: Dew [todo]",
  ]
  const frame = await waitFrame(rows)
  for (const row of rows) {
    expect(occurrences(frame, row)).toBe(1)
  }
  expect(frame).not.toContain(SUBTITLE)
})

test("terminal width 24 preserves sidebar clipping without a detail viewport or crash", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", ["a"])])
  await renderDashboard(SMALLEST_WIDTH)
  const frame = await waitFrame([SLUG, "Planned", "↑↓ navigate"])
  expect(occurrences(frame, SLUG)).toBe(1)
  // The preserved 28-column sidebar exceeds the terminal; no detail content can fit.
  for (const detail of ["Outcome:", "Tasks", SUBTITLE, "W1", "W2", "Ash", "Bee", "Scope"]) {
    expect(frame).not.toContain(detail)
  }
})
