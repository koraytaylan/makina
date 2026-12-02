/** What a host-owned stage drive works with: a driver, the host-verified progress of one step and the verified result. */

import type { TaskCheckpoint } from "./checkpointTypes.ts"

/** Host-verified state after one step of a task's or a repair's stage drive. */
interface TaskProgress {
  stage: Exclude<TaskCheckpoint["stage"], "registered">
  done: boolean
  evidence: string
  /** `questions` is set when the outcome needs the user's answers before the work can continue. */
  outcome?: { ok: boolean; detail: string; questions?: readonly string[] }
}

/** A host-owned state machine of stages; only the host's stage drive advances it. */
interface TaskDriver {
  initial: TaskProgress
  advance: (signal: AbortSignal) => Promise<TaskProgress>
}

/** A driven task's or repair's verified terminal result. */
interface TaskDriveResult {
  outcome: { ok: boolean; detail: string; questions?: readonly string[] }
}

export type { TaskDriveResult, TaskDriver, TaskProgress }
