import { afterEach, expect, mock, test } from "bun:test"
import { RUN_STATE_LABELS, type RunState } from "@makina/core/dashboardTypes.ts"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { TaskProgressBar } from "../src/factoryProgressView.tsx"
import { INITIAL_PROGRESS } from "./tuiProgressFixture.ts"

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

const REVIEW_OBSERVATION_MS = 600_000
const LAST_PROGRESS_AGO_MS = 1000
/** Shared footer/dashboard cause limit, in code points. */
const REASON_LIMIT = 80
const LONG_REASON_CHARS = 100
const WIDE_FRAME_WIDTH = 140
const ELAPSED_MS = 3_700_000
const SPENT_TOKENS = { input: 10_000, output: 2000, reasoning: 0, cacheRead: 500, cacheWrite: 0 }

const PALETTE = { error: "#ff0000", warning: "#ffaa00", success: "#00ff00", info: "#0088ff" }
const ACCENT = "#57a3ff"

test("renders the active task count as a progress bar", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ slug: "0001-progress", phase: "running", completed: 3, total: 8 }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 60, height: 3 },
  )
  await setup.renderOnce()

  const frame = setup.captureCharFrame()
  expect(frame).toContain("███░░░░░░░ 3/8")
  expect(frame).not.toContain("Makina")
})

test.each([
  ["starting", "starting", ACCENT],
  ["running", "running", ACCENT],
  ["stopping", "stop requested", PALETTE.warning],
  ["unverified", "lock unverified", PALETTE.warning],
] as const)(
  "renders checkpointless %s by plan and state without fictitious counts",
  async (phase, label, color) => {
    const slug = "0002-starting"
    setup = await testRender(
      () => <TaskProgressBar progress={{ slug, phase }} accent={ACCENT} palette={PALETTE} />,
      { width: 80, height: 3 },
    )
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain(`${slug} · ${label}`)
    expect(frame).not.toContain("/")
    expect(frame).not.toContain("░")
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
    expect(spans.find((span) => span.text.includes(slug))?.fg.toInts()).toEqual(
      RGBA.fromHex(color).toInts(),
    )
  },
)

test.each([
  ["running", ""],
  ["integrating", ""],
  ["stopping", " · stop requested"],
  ["stopped", " · stopped"],
  ["failed", " · failed"],
  ["landed", " · complete"],
  ["review", " · in review"],
  ["interrupted", " · interrupted"],
  ["unverified", " · lock unverified"],
] as const)("renders %s lifecycle progress", async (phase, label) => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain(`███░░░░░░░ 3/8${label}`)
  expect(frame).not.toContain("integration review")
})

test("renders the run's elapsed time and token total beside its counts", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, elapsedMs: ELAPSED_MS, tokens: SPENT_TOKENS }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("███░░░░░░░ 3/8 · 1h 1m · 12.5k tok")
})

test.each([
  ["running", ACCENT],
  ["integrating", ACCENT],
  ["stopping", PALETTE.warning],
  ["stopped", PALETTE.warning],
  ["interrupted", PALETTE.warning],
  ["unverified", PALETTE.warning],
  ["failed", PALETTE.error],
  ["landed", PALETTE.success],
  ["review", PALETTE.info],
] as const)("colors %s progress with %s", async (phase, color) => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
  const bar = spans.find((span) => span.text.includes("3/8"))
  expect(bar?.fg.toInts()).toEqual(RGBA.fromHex(color).toInts())
})

test("reuses the bar for review progress once every task is accepted", async () => {
  const now = Date.now()
  const activity = {
    stage: "review" as const,
    label: "batch review",
    completed: 10,
    total: 70,
    startedAt: now - REVIEW_OBSERVATION_MS,
    updatedAt: now,
    lastProgressAt: now - LAST_PROGRESS_AGO_MS,
  }
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, completed: 8, total: 8, phase: "integrating", activity }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 100, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("█░░░░░░░░░ 10/70")
  expect(frame).toContain("remaining")
  expect(frame).not.toContain("batch review")
  expect(frame).not.toContain("integration review")
  expect(frame).not.toContain("8/8")
})

test("keeps the task bar while tasks are still incomplete", async () => {
  const now = Date.now()
  const activity = {
    stage: "review" as const,
    label: "batch review",
    completed: 4,
    total: 70,
    startedAt: now - REVIEW_OBSERVATION_MS,
    updatedAt: now,
    lastProgressAt: now - LAST_PROGRESS_AGO_MS,
  }
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "integrating", activity }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 100, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("███░░░░░░░ 3/8")
  expect(frame).not.toContain("4/70")
})

test("names an unverifiable lock and truncates long causes by code point", async () => {
  const reason = "é".repeat(LONG_REASON_CHARS)
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "unverified", reason }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: WIDE_FRAME_WIDTH, height: 3 },
  )
  await setup.renderOnce()
  const kept = "é".repeat(REASON_LIMIT - 1)
  expect(setup.captureCharFrame()).toContain(`3/8 · lock unverified · ${kept}…`)
})

test.each([
  ["running", "", PALETTE.warning],
  ["integrating", "", PALETTE.warning],
  ["landed", " · complete", PALETTE.success],
  ["failed", " · failed", PALETTE.error],
] as const)(
  "qualifies %s counts read from an unreadable plan record",
  async (phase, label, color) => {
    const readError = "plan files unreadable: tasks/0101-first.md: EACCES: permission denied"
    setup = await testRender(
      () => (
        <TaskProgressBar
          progress={{ ...INITIAL_PROGRESS, phase, readError }}
          accent={ACCENT}
          palette={PALETTE}
        />
      ),
      { width: WIDE_FRAME_WIDTH, height: 3 },
    )
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain(`3/8${label} · unreadable: ${readError}`)
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
    const bar = spans.find((span) => span.text.includes("3/8"))
    expect(bar?.fg.toInts()).toEqual(RGBA.fromHex(color).toInts())
  },
)

test("names both a stop cause and an unreadable plan record", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "stopped", reason: "user", readError: "EACCES" }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: WIDE_FRAME_WIDTH, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8 · stopped · user · unreadable: EACCES")
})

test("a run in review names the request it awaits, in the calm info color", async () => {
  const reason = "Awaiting the merge of https://github.com/owner/name/pull/7"
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, completed: 8, total: 8, phase: "review", reason }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: WIDE_FRAME_WIDTH, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain(`8/8 · in review · ${reason}`)
  const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
  const bar = spans.find((span) => span.text.includes("8/8"))
  expect(bar?.fg.toInts()).toEqual(RGBA.fromHex(PALETTE.info).toInts())
})

test.each(Object.keys(RUN_STATE_LABELS) as RunState[])(
  "draws every run state, %s included, with a label and a palette color",
  async (phase) => {
    setup = await testRender(
      () => (
        <TaskProgressBar
          progress={{ ...INITIAL_PROGRESS, phase }}
          accent={ACCENT}
          palette={PALETTE}
        />
      ),
      { width: 80, height: 3 },
    )
    await setup.renderOnce()
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
    const bar = spans.find((span) => span.text.includes("3/8"))
    const colors = [ACCENT, ...Object.values(PALETTE)].map((color) => RGBA.fromHex(color).toInts())
    expect(colors).toContainEqual(bar?.fg.toInts() ?? [0, 0, 0, 0])
    expect(setup.captureCharFrame()).not.toContain("undefined")
  },
)
