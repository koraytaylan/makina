import { afterEach, expect, test } from "bun:test"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import {
  DASHBOARD_DETAIL_ID,
  DASHBOARD_SIDEBAR_ID,
  dashboardSidebarWidth,
  detailContentWidth,
} from "@makina/core/dashboardLayout.ts"
import {
  MODEL_ID_KEY,
  PARENT_ID_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { required } from "@makina/core/test/required.ts"
import { MarkdownRenderable, ScrollBoxRenderable } from "@opentui/core"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  setup,
  WIDE_WIDTH,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import {
  OVERFLOWING_ROWS,
  occurrences,
  recordingRunServices,
  SIDEBAR_GEOMETRY_WIDTHS,
  selectTimeline,
  servePlans,
  settle,
} from "./tuiDashboardHelpers1.tsx"
import { ownedCheckpoint } from "./tuiDashboardHelpers2.tsx"

afterEach(disposeDashboardHarness)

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
    { signal: expect.any(AbortSignal) },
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
