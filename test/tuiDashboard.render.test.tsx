import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { noop } from "../src/noop.ts"
import { MakinaDashboard } from "../src/tuiDashboard.tsx"

const MAX_FRAMES = 100
const FRAME_DELAY_MS = 10
let root = ""
let setup: TestRendererSetup | undefined
afterEach(async () => {
  await setup?.dispose()
  setup = undefined
  if (root) await rm(root, { recursive: true, force: true })
})

async function waitFrame(renderer: TestRendererSetup, attempt = 0): Promise<string> {
  await renderer.renderOnce()
  const frame = renderer.captureCharFrame()
  if (frame.includes("Build the widget")) return frame
  if (attempt >= MAX_FRAMES) throw new Error(`Dashboard did not load: ${frame}`)
  await new Promise((resolve) => setTimeout(resolve, FRAME_DELAY_MS))
  return waitFrame(renderer, attempt + 1)
}

test("dashboard markdown renders using the active OpenTUI runtime", async () => {
  root = await mkdtemp(join(tmpdir(), "makina-dashboard-render-"))
  const plan = join(root, "docs/plans/0001-widget")
  await mkdir(plan, { recursive: true })
  await writeFile(join(plan, "PLAN.md"), "# Scope\nBuild the widget.\n")
  await writeFile(join(plan, "STATUS.md"), "# Plan 0001 — Widget\n- **Status:** Planned.\n")
  const context = {
    theme: {
      text: { base: "#eeeeee", muted: "#888888" },
      hue: { accent: { 400: "#4488ff" } },
      background: { base: "#111111", raised: { base: "#222222", high: "#333333" } },
      markdown: {
        heading: "#4488ff",
        strong: "#eeeeee",
        emphasis: "#eeeeee",
        code: "#88ff88",
        link: "#4488ff",
        listItem: "#eeeeee",
        blockQuote: "#888888",
      },
      syntax: { comment: "#888888", string: "#88ff88" },
    },
    keymap: { layer: noop },
    data: { session: { status: () => "idle" } },
    ui: { format: { path: (path: string) => path } },
  } as unknown as TuiContext
  setup = await testRender(
    () => (
      <MakinaDashboard
        root={root}
        sessionID="dashboard"
        panelWidth={100}
        onClose={noop}
        context={context}
      />
    ),
    { width: 100, height: 24 },
  )
  const frame = await waitFrame(setup)
  expect(frame).toContain("Widget")
  expect(frame).toContain("0001-widget")
})
