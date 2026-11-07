import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import {
  dashboardPaneTree,
  FOOTER_TEXT,
  PRESS_HINT_TEXT,
} from "../src/claude/dashboardPaneView.tsx"
import type { PaneModel, PaneTask } from "../src/claude/paneModel.ts"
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

/** A pane model with one running card, with the agent a press opens when it has one. */
function runningCardModel(agentId?: string): PaneModel {
  const running: PaneTask = {
    status: "in_progress",
    id: "T1",
    title: "Add the widget",
    stage: "develop",
    ...(agentId !== undefined && { agentId }),
  }
  return {
    ...dashboardPaneModel([planFixture({ execution: "running" })]),
    tasks: { rows: [running] },
  }
}

test("a press on a card with an agent opens that task's agent, and the footer says so", () => {
  const opened: PaneTask[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"), {
    frame: 0,
    columns: COLUMNS,
    openAgent: (task) => opened.push(task),
  })
  const button = drawnForm(tree, "task-T1")
  const press = button.onPress as () => void
  press()
  expect(opened.map(({ agentId }) => agentId)).toEqual(["agent-1"])
  expect(drawnText(tree)).toContain(`${PRESS_HINT_TEXT} · ${FOOTER_TEXT}`)
})

test("a card with no agent, a surface with no buttons, or a drawing with no handler, draws a plain row and no press hint", () => {
  const view = { frame: 0, columns: COLUMNS, openAgent: () => undefined }
  const unbound = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel(), view)
  expect(drawnForms(unbound)).toEqual([])
  expect(drawnText(unbound)).toContain(FOOTER_TEXT)
  const buttonless = dashboardPaneTree(RECORDING_ELEMENTS, runningCardModel("agent-1"), view)
  expect(drawnText(buttonless)).toContain("T1")
  expect(drawnText(buttonless).at(-1)).toBe(FOOTER_TEXT)
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, runningCardModel("agent-1"))
  expect(drawnText(unhandled).at(-1)).toBe(FOOTER_TEXT)
})
