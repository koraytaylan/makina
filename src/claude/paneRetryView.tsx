/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * A failed task's retry button on the dashboard pane: drawn at the end of the task's row where the
 * surface draws buttons, the drawing handles a press and the task names the plan a retry runs in.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import type { PaneTask } from "./paneModel.ts"
import { BUTTON_CHROME_CELLS } from "./panePlanDraw.ts"

/** What a press on a failed task's retry button does. */
type TaskRetryPress = (task: PaneTask) => void

/** The label of a failed task's retry button. */
const RETRY_BUTTON_LABEL = "retry"

/** What the footer leads with while a failed task draws its retry button. */
const RETRY_PRESS_HINT_TEXT = "Press retry on a failed task"

/** Whether a drawing with `press` draws the task's retry button: a failed task naming its plan, on a surface with buttons. */
function drawsRetry(
  elements: ModElements,
  task: PaneTask,
  press: TaskRetryPress | undefined,
): boolean {
  return elements.Button !== undefined && press !== undefined && task.retryPlan !== undefined
}

/** A failed task's retry button, or nothing where the drawing draws none; a surface finds it again by its key. */
function retryButton(
  elements: ModElements,
  task: PaneTask,
  press: TaskRetryPress | undefined,
): ModNode[] {
  const { Button } = elements
  if (Button === undefined || press === undefined || !drawsRetry(elements, task, press)) {
    return []
  }
  return [
    <Button
      key={`retry-${task.retryPlan}-${task.id}`}
      label={RETRY_BUTTON_LABEL}
      variant="primary"
      onPress={() => press(task)}
    />,
  ]
}

/** The cells a row's retry button takes as the terminal draws it, or zero for a row with none. */
function retryRoom(button: readonly ModNode[]): number {
  if (button.length === 0) {
    return 0
  }
  return RETRY_BUTTON_LABEL.length + BUTTON_CHROME_CELLS
}

export type { TaskRetryPress }
export { drawsRetry, RETRY_BUTTON_LABEL, RETRY_PRESS_HINT_TEXT, retryButton, retryRoom }
