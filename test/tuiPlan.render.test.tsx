/**
 * Headless render test for the plan review page: the real OpenTUI test
 * renderer drives the component — the sidebar lists the draft's files in
 * review order, the content pane shows the selected file, and arrow keys
 * move the selection. The test renderer renders on demand, so waits poll
 * with real timers while the component's async file loads land.
 * No OpenCode host, no model calls.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { noop } from "../src/noop.ts"
import { PlanReview, type ReviewTheme } from "../src/tuiPlan.tsx"

const TUI_RENDER_TEST_TIMEOUT_MS = 30_000
const FRAME_POLL_INTERVAL_MS = 15

const theme: ReviewTheme = {
  fg: "#e6e6e6",
  fgMuted: "#8a8a8a",
  accent: "#57a3ff",
  bg: "#111111",
  bgRaised: "#1a1a1a",
  bgSelected: "#2a2a2a",
}

const dirs: string[] = []
const setups: TestRendererSetup[] = []

test(
  "branch review shows only its batch documents, not inherited plans",
  async () => {
    const dir = await fixture()
    await mkdir(join(dir, "0001-batch"))
    await writeFile(join(dir, "0001-batch", "PLAN.md"), "# New branch plan marker")
    const setup = await testRender(
      () => (
        <PlanReview
          draft="plans/batch"
          draftDir={dir}
          planNames={["0001-batch"]}
          theme={theme}
          onBack={noop}
        />
      ),
      { width: 100, height: 24 },
    )
    setups.push(setup)
    const frame = await waitFrame(setup, (text) => text.includes("New branch plan marker"))
    expect(frame).toContain("0001-batch/PLAN.md")
    expect(frame).not.toContain("Architecture marker")
  },
  TUI_RENDER_TEST_TIMEOUT_MS,
)

afterEach(async () => {
  await Promise.all(setups.splice(0).map((setup) => setup.dispose().catch(noop)))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const dir = join(tmpdir(), `makina-review-${crypto.randomUUID()}`)
  dirs.push(dir)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(join(dir, "STATUS.md"), "# Status marker\n")
  await writeFile(join(dir, "PLAN.md"), "# Plan marker\n")
  await writeFile(join(dir, "ARCHITECTURE.md"), "# Architecture marker\n")
  await writeFile(join(dir, "tasks", "0101-first.md"), "# First task marker\n")
  return dir
}

async function open(dir: string, onBack: () => void = noop): Promise<TestRendererSetup> {
  const setup = await testRender(
    () => <PlanReview draft="0004-x" draftDir={dir} theme={theme} onBack={onBack} />,
    { width: 100, height: 24 },
  )
  setups.push(setup)
  return setup
}

/** Poll rendered frames on the on-demand test renderer until the predicate holds. */
async function waitFrame(
  setup: TestRendererSetup,
  predicate: (frame: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let frame = ""
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: The next frame depends on the previous render.
    await setup.renderOnce()
    frame = setup.captureCharFrame()
    if (predicate(frame)) {
      return frame
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for a frame; last frame:\n${frame}`)
    }
    // biome-ignore lint/performance/noAwaitInLoops: Polling delay separates frame render attempts.
    await new Promise((resolve) => setTimeout(resolve, FRAME_POLL_INTERVAL_MS))
  }
}

test(
  "shows the draft files in the sidebar and the selected file's content",
  async () => {
    const dir = await fixture()
    const setup = await open(dir)
    const frame = await waitFrame(
      setup,
      (candidate) => candidate.includes("PLAN.md") && candidate.includes("Plan marker"),
    )

    expect(frame).toContain("makina plan review")
    expect(frame).toContain("0004-x")
    expect(frame).toContain("esc back")
    // Sidebar order: plan documents first, then task packets.
    expect(frame.indexOf("PLAN.md")).toBeLessThan(frame.indexOf("ARCHITECTURE.md"))
    expect(frame.indexOf("ARCHITECTURE.md")).toBeLessThan(frame.indexOf("STATUS.md"))
    expect(frame.indexOf("STATUS.md")).toBeLessThan(frame.indexOf("tasks/0101-first.md"))
  },
  TUI_RENDER_TEST_TIMEOUT_MS,
)

test(
  "arrow keys move the sidebar selection and swap the content pane",
  async () => {
    const dir = await fixture()
    const setup = await open(dir)
    await waitFrame(setup, (frame) => frame.includes("Plan marker"))

    setup.mockInput.pressKey("ARROW_DOWN")
    await waitFrame(setup, (frame) => frame.includes("Architecture marker"))

    setup.mockInput.pressKey("ARROW_DOWN")
    await waitFrame(setup, (frame) => frame.includes("Status marker"))

    setup.mockInput.pressKey("ARROW_DOWN")
    await waitFrame(setup, (frame) => frame.includes("First task marker"))

    // Wrap-around comes back to the first file.
    setup.mockInput.pressKey("ARROW_DOWN")
    await waitFrame(setup, (frame) => frame.includes("Plan marker"))
  },
  TUI_RENDER_TEST_TIMEOUT_MS,
)

test(
  "a missing draft directory renders the error instead of files",
  async () => {
    const dir = join(tmpdir(), `makina-review-missing-${crypto.randomUUID()}`)
    const setup = await open(dir)
    const frame = await waitFrame(setup, (candidate) => candidate.includes("ENOENT"))
    expect(frame).not.toContain("The draft has no files yet.")
    expect(frame).not.toContain("PLAN.md")
  },
  TUI_RENDER_TEST_TIMEOUT_MS,
)
