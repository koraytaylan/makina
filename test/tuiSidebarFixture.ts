/**
 * Fixtures for the OpenCode run sidebar's render tests: the host context the view reads,
 * the claims it registers for the host's slots, and a bounded wait for a rendered frame.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { noop } from "../src/noop.ts"
import { RUN_PANEL_NAME } from "../src/opencode/runPanel.ts"
import { registerRunSidebar } from "../src/opencode/tuiSidebarRun.tsx"

const MAX_FRAMES = 2000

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

/** Render bounded settling frames until every needle is present. */
async function waitForFrame(
  setup: TestRendererSetup | undefined,
  needle: string | string[],
  attempt = 0,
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
  if (attempt >= MAX_FRAMES) {
    return frame
  }
  await new Promise<void>((resolve) => setImmediate(resolve))
  return waitForFrame(setup, needle, attempt + 1)
}

export { sidebarClaim, sidebarContext, waitForFrame }
