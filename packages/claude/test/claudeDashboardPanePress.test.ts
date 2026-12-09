import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import { dashboardPaneTree, FOOTER_TEXT, PRESS_HINT_TEXT } from "../src/dashboardPaneView.tsx"
import type { PaneDetail } from "../src/paneDetailView.tsx"
import type { PaneModel, PaneTask } from "../src/paneModel.ts"
import { planFixture } from "./claudeDashboardPaneFixtures.ts"
import {
  drawnForm,
  drawnForms,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
} from "./claudeModUiHarness.ts"

/** The pane width these tests lay out for. */
const COLUMNS = 60

/** The plan slug the running card belongs to. */
const PLAN = "0001-plan"

/** A pane model with one running card of {@link PLAN}, with the agent a press on its detail opens when it has one. */
function runningCardModel(agentId?: string): PaneModel {
  const running: PaneTask = {
    status: "in_progress",
    id: "T1",
    title: "Add the widget",
    stage: "develop",
    plan: PLAN,
    ...(agentId !== undefined && { agentId }),
  }
  return {
    ...dashboardPaneModel([planFixture({ execution: "running" })]),
    tasks: { rows: [running] },
  }
}

/** A detail tab on the running card, showing `log` and the card's row. */
function detailOn(overrides: Partial<PaneDetail> = {}): PaneDetail {
  return {
    tabs: [{ key: "k1", label: "T1" }],
    active: "k1",
    task: runningCardModel("agent-1").tasks.rows[0],
    log: {
      lines: [
        { kind: "stage", text: "develop · round 1" },
        { kind: "output", text: "lint: 3 errors" },
      ],
    },
    onSelect: () => undefined,
    onClose: () => undefined,
    ...overrides,
  }
}

test("a press on a task row opens its detail, and the footer names the press", () => {
  const opened: string[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"), {
    frame: 0,
    columns: COLUMNS,
    openDetail: (task) => opened.push(task.id),
  })
  const press = drawnForm(tree, `task-${PLAN}-T1`).onPress as () => void
  press()
  expect(opened).toEqual(["T1"])
  expect(drawnText(tree)).toContain(`${PRESS_HINT_TEXT} · ${FOOTER_TEXT}`)
})

test("two plans' tasks of one id draw buttons of different keys", () => {
  const model = runningCardModel()
  const [running] = model.tasks.rows
  if (running === undefined) {
    throw new Error("the model must hold its running card")
  }
  const other = { ...running, plan: "0002-other-plan" }
  const tree = dashboardPaneTree(
    RECORDING_PRESSABLE_ELEMENTS,
    { ...model, tasks: { rows: [running, other] } },
    { frame: 0, columns: COLUMNS, openDetail: () => undefined },
  )
  expect(drawnForms(tree).map((props) => props.key)).toEqual([
    `task-${PLAN}-T1`,
    "task-0002-other-plan-T1",
  ])
})

test("a task with no plan, a surface with no buttons, or a drawing with no handler, draws a plain row and no press hint", () => {
  const view = { frame: 0, columns: COLUMNS, openDetail: () => undefined }
  const unplannedModel: PaneModel = {
    ...runningCardModel(),
    tasks: {
      rows: [{ status: "in_progress", id: "T1", title: "Add the widget", stage: "develop" }],
    },
  }
  const unplanned = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, unplannedModel, view)
  expect(drawnForms(unplanned)).toEqual([])
  expect(drawnText(unplanned)).toContain(FOOTER_TEXT)
  const buttonless = dashboardPaneTree(RECORDING_ELEMENTS, runningCardModel("agent-1"), view)
  expect(drawnText(buttonless)).toContain("T1")
  expect(drawnText(buttonless).at(-1)).toBe(FOOTER_TEXT)
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"))
  expect(drawnText(unhandled).at(-1)).toBe(FOOTER_TEXT)
})

test("an open detail draws its tabs, its task's header, its agent button and its whole log in place of the run", () => {
  const agents: (string | undefined)[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"), {
    frame: 0,
    columns: COLUMNS,
    openAgent: (task) => agents.push(task.agentId),
    detail: detailOn(),
  })
  expect(drawnForm(tree, "tab-k1")).toBeDefined()
  expect(drawnForm(tree, "close-k1")).toBeDefined()
  const agent = drawnForm(tree, "agent-T1").onPress as () => void
  agent()
  expect(agents).toEqual(["agent-1"])
  const text = drawnText(tree)
  expect(text).toContain("develop · round 1")
  expect(text).toContain("lint: 3 errors")
  expect(text.some((line) => line.includes("Add the widget"))).toBe(true)
})

test("closing a detail and selecting a tab hand the key back to the pane's presses", () => {
  const closed: string[] = []
  const selected: string[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"), {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn({ onClose: (key) => closed.push(key), onSelect: (key) => selected.push(key) }),
  })
  const close = drawnForm(tree, "close-k1").onPress as () => void
  close()
  const select = drawnForm(tree, "tab-k1").onPress as () => void
  select()
  expect(closed).toEqual(["k1"])
  expect(selected).toEqual(["k1"])
})

test("a detail whose task left the model says so, and a log that could not be read says why", () => {
  const gone = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel(), {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn({ task: undefined }),
  })
  expect(drawnText(gone)).toContain("This task is no longer in its plan.")
  const unreadable = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel(), {
    frame: 0,
    columns: COLUMNS,
    detail: detailOn({ log: { error: "the log is missing" } }),
  })
  expect(drawnText(unreadable)).toContain("the log is missing")
})
