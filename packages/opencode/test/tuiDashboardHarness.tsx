import { mock, spyOn } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { noop } from "@makina/core/noop.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { MakinaDashboard } from "../src/tuiDashboard.tsx"

/**
 * How long a frame or an action's effect is waited for, and the pause between two frames. The dashboard draws
 * what file reads return, and frames rendered in a row give those no time. The wait ends before the shortest
 * test timeout, and is read on the monotonic clock, which a test that moves the system time leaves alone.
 */
const FRAME_WAIT = { timeoutMs: 4000, intervalMs: 5 }

const POLL_INTERVAL_MS = 2000

const WIDE_WIDTH = 180

const FRAME_HEIGHT = 60

const NARROW_WIDTH = 40

const SLUG = "0001-widget"

const ACCENT_HUE_STEP = 400

let root = ""

let setup: TestRendererSetup | undefined

/** The fixture directory's name in a frame; its random suffix can spell any text a test says is absent. */
const FIXTURE_DIRECTORY_PATTERN = /makina-dashboard-render-[0-9A-Za-z]+/gu

/** Trim trailing blanks and empty lines so failure messages show real rendered content. */
function visibleFrame(frame: string): string {
  return frame
    .replace(FIXTURE_DIRECTORY_PATTERN, "makina-dashboard-render")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join("\n")
}

/** Render frames until one holds every needle and not the absent one, or fail the test with the last frame drawn. */
async function waitFrame(
  needle: string | string[],
  absent = "",
  deadline = performance.now() + FRAME_WAIT.timeoutMs,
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
  if (performance.now() >= deadline) {
    throw new Error(`Dashboard did not show ${needle}: ${visibleFrame(frame)}`)
  }
  await Bun.sleep(FRAME_WAIT.intervalMs)
  return waitFrame(needle, absent, deadline)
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

/** A host keymap that records each command's run, `enabled` and layer mode, and whether its layer is enabled. */
function capturedKeymap() {
  const commands = new Map<string, { run: () => unknown; enabled?: boolean | (() => boolean) }>()
  const modes = new Map<string, string | undefined>()
  let layerLive = () => true
  const layer: TuiContext["keymap"]["layer"] = (factory) => {
    const declared = factory()
    const { enabled = true } = declared
    layerLive = () => enabled === true || (typeof enabled === "function" && enabled())
    for (const command of declared.commands ?? []) {
      // Inline commands without ids cannot be captured or run by id.
      if (command.id && command.run) {
        commands.set(command.id, { run: command.run, enabled: command.enabled })
        modes.set(command.id, declared.mode)
      }
    }
    return noop
  }
  return { commands, modes, layer, layerLive: () => layerLive() }
}

function dashboardHarness(running = false) {
  const poll = captureDashboardPoll()
  const { commands, modes, layer, layerLive } = capturedKeymap()
  // The host panel's focus, which the dashboard is given as its slot's `focused` input.
  const [focused, setFocused] = createSignal(true)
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
    focused,
    setFocused,
    /**
     * Whether the host keymap would dispatch a command while `active` is the
     * current input mode: a layer without a mode belongs to the base mode and
     * only "global" opts out of mode filtering, and a disabled layer reaches nothing.
     */
    reachable(id: string, active: string) {
      const command = `makina.dashboard.${id}`
      if (!commands.has(command)) {
        throw new Error(`Missing command ${id}`)
      }
      const mode = modes.get(command) ?? "base"
      return layerLive() && (mode === "global" || mode === active)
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
        focused={harness.focused()}
        onClose={harness.onClose}
        context={harness.context}
      />
    ),
    { width, height: FRAME_HEIGHT },
  )
  await waitFrame(ready)
  return harness
}

export {
  addPlan,
  dashboardHarness,
  FRAME_WAIT,
  fixture,
  NARROW_WIDTH,
  packet,
  renderDashboard,
  root,
  SLUG,
  setup,
  WIDE_WIDTH,
  waitFrame,
}

/** Disposes the render harness a test created and removes its fixture root. */
export async function disposeDashboardHarness(): Promise<void> {
  await setup?.dispose()
  setup = undefined
  mock.restore()
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
  root = ""
}
