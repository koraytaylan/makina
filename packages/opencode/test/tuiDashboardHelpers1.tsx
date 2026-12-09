import { mock, spyOn } from "bun:test"
import { registeredTask } from "@makina/core/checkpoint.ts"
import type { TaskCheckpoint } from "@makina/core/checkpointTypes.ts"
import { DASHBOARD_TIMELINE_SELECTED_ID } from "@makina/core/dashboardLayout.ts"
import { MODEL_ID_KEY, PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { required } from "@makina/core/test/required.ts"
import { TextRenderable } from "@opentui/core"

import {
  type dashboardHarness,
  FRAME_WAIT,
  NARROW_WIDTH,
  packet,
  root,
  setup,
  WIDE_WIDTH,
} from "./tuiDashboardHarness.tsx"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40

/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)

const COMPACT_WIDTH = 55

const SMALLEST_WIDTH = 24

/** Panel widths where the sidebar sits at its minimum clamp, just above it, and on its ratio. */
const SIDEBAR_MIN_CLAMP_WIDTH = 60

const SIDEBAR_MID_WIDTH = 85

const SIDEBAR_RATIO_WIDTH = 150

const SUBTITLE = "Timeline — logical order, not elapsed time"

const FOOTER =
  "↑↓ navigate · →/enter expand/open · ← collapse/back/close · tab pane · i run/resume · s stop · t retry failed task · r refresh · esc/q close"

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
 * An action that never settles within {@link FRAME_WAIT} fails the test.
 */
async function settleUntil(
  done: () => boolean,
  deadline = performance.now() + FRAME_WAIT.timeoutMs,
): Promise<void> {
  if (done()) {
    return
  }
  if (performance.now() >= deadline) {
    throw new Error("Dashboard action did not settle")
  }
  await Bun.sleep(FRAME_WAIT.intervalMs)
  await setup?.renderOnce()
  return settleUntil(done, deadline)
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

/**
 * Serve `plans` (derived from the real fixture snapshot) and the fixture's tracker work for every
 * dashboard load. A load then reads no file, so the frames of {@link settle} cover a whole reload.
 */
async function servePlans(
  derive: (
    plans: Awaited<ReturnType<typeof import("@makina/core/dashboard.ts").loadDashboardPlans>>,
  ) => unknown[],
) {
  const dashboardModule = await import("@makina/core/dashboard.ts")
  const workModule = await import("@makina/core/dashboardWork.ts")
  const [plans, work] = await Promise.all([
    dashboardModule.loadDashboardPlans(root),
    workModule.loadDashboardWork(root),
  ])
  spyOn(dashboardModule, "loadDashboardPlans").mockImplementation(() =>
    Promise.resolve(derive(plans) as typeof plans),
  )
  spyOn(workModule, "loadDashboardWork").mockImplementation(() => Promise.resolve(work))
}

const SIDEBAR_GEOMETRY_WIDTHS = [
  NARROW_WIDTH,
  COMPACT_WIDTH,
  SIDEBAR_MIN_CLAMP_WIDTH,
  SIDEBAR_MID_WIDTH,
  SIDEBAR_RATIO_WIDTH,
  WIDE_WIDTH,
]

const OVERFLOWING_ROWS = 80

export {
  COMPACT_WIDTH,
  checkpointTask,
  FIXTURE_BASE_OID,
  FLAT_TIMELINE_OCCURRENCES,
  FOOTER,
  GROUP_LABEL_LIMIT,
  GROUPED_TIMELINE_ORDER,
  GROUPED_UNRESOLVED_COUNT,
  LONG_WORKSTREAMS,
  OVERFLOWING_ROWS,
  occurrences,
  RUN_ELAPSED_MS,
  RUN_TOKENS,
  recordingRunServices,
  runCommands,
  runServices,
  SIDEBAR_GEOMETRY_WIDTHS,
  SMALLEST_WIDTH,
  SUBTITLE,
  selectedTimelineText,
  selectTimeline,
  servePlans,
  settle,
  settleUntil,
  togglePackets,
  waveHeaderGeometry,
  waveHeaderStart,
}
