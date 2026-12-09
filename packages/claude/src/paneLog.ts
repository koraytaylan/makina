/**
 * One line of a task's log on the dashboard pane's wire: its kind and bounded text. A type only, so
 * the task log's page parser (`paneTaskLogModel.ts`) and the detail tab share one shape.
 */

import type { TaskLogKind } from "../../core/src/taskLog.ts"

/** One line of a task's log: what it reports and its bounded text. */
interface PaneLogLine {
  readonly kind: TaskLogKind
  readonly text: string
}

export type { PaneLogLine }
