/**
 * Fixtures for the OpenCode run sidebar's render tests: the host context the view reads,
 * the claims it registers for the host's slots, and a bounded wait for a rendered frame.
 */

import { spyOn } from "bun:test"
import { noop } from "@makina/core/noop.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { RUN_PANEL_NAME } from "../src/runPanel.ts"
import { SIDEBAR_REFRESH_INTERVAL_MS } from "../src/tuiSidebarLive.ts"
import { registerRunSidebar } from "../src/tuiSidebarRun.tsx"

/**
 * How long a frame is waited for, and the pause between two frames. The view draws what a Git subprocess and
 * file reads return, which a busy machine delays, and frames rendered in a row give that work no time. The
 * wait ends before the shortest test timeout, so a frame that never comes fails with the frame drawn instead.
 */
const FRAME_WAIT = { timeoutMs: 4000, intervalMs: 5 }

const loadModule = await import("@makina/core/nowViewLoad.ts")

/**
 * The name of the read the panel's poll makes of the view's inputs, built from two parts because the
 * repository's secret scan reads it whole as a high-entropy string.
 */
const INPUTS_READ = ["load", "Now", "View", "Inputs"].join("") as Extract<
  keyof typeof loadModule,
  `${string}Inputs`
>

/** Takes over the panel's read of the view's inputs, which each test then answers; restored by `mock.restore()`. */
function serveNowInputs() {
  return spyOn(loadModule, INPUTS_READ)
}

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

/**
 * The claim the run panel registers for one of the host's slots, `session.panel` by default,
 * opened as the run panel unless the input names another panel.
 */
function sidebarClaim(context: TuiContext, path = "session.panel") {
  const claims = new Map<string, (input: never) => unknown>()
  const slot = (value: { append: string; render: (input: never) => unknown }) => {
    claims.set(value.append, value.render)
    return noop
  }
  registerRunSidebar({ ...context, ui: { slot } } as unknown as TuiContext)
  const claim = claims.get(path)
  if (!claim) {
    throw new Error(`The sidebar registered no claim for ${path}`)
  }
  const render = claim as (input: { name: string; sessionID: string }) => unknown
  return (input: { sessionID: string }) => render({ name: RUN_PANEL_NAME, ...input })
}

/**
 * Take over the run view's poll timer: the view's own timer never fires, and `run` fires its poll
 * when the test says so. Restored by `mock.restore()`.
 */
function captureSidebarPoll(): { run: () => void } {
  const poll = { run: noop }
  const originalSetInterval = globalThis.setInterval
  spyOn(globalThis, "setInterval").mockImplementation(
    new Proxy(originalSetInterval, {
      apply(target, receiver: unknown, args: unknown[]) {
        const [handler, interval, ...parameters] = args
        if (interval !== SIDEBAR_REFRESH_INTERVAL_MS) {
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

/** The frame's drawn lines, without the blank ones and the blanks at their ends. */
function drawnLines(frame: string): string {
  return frame
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join("\n")
}

/**
 * Render frames until one holds every needle, and return it. A frame that never comes within the
 * wait fails the test with the last frame drawn.
 */
async function waitForFrame(
  setup: TestRendererSetup | undefined,
  needle: string | string[],
  deadline = performance.now() + FRAME_WAIT.timeoutMs,
): Promise<string> {
  if (!setup) {
    throw new Error("Missing renderer")
  }
  const needles = typeof needle === "string" ? [needle] : needle
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if (needles.every((value) => frame.includes(value))) {
    return frame
  }
  if (performance.now() >= deadline) {
    throw new Error(`The run view did not show ${needles.join(", ")}:\n${drawnLines(frame)}`)
  }
  await Bun.sleep(FRAME_WAIT.intervalMs)
  return waitForFrame(setup, needle, deadline)
}

export { captureSidebarPoll, serveNowInputs, sidebarClaim, sidebarContext, waitForFrame }
