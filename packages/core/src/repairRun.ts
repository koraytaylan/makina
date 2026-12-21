/** One admitted repair's state: its request, settled inputs, tracking and cancellation. */
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { Operation } from "./operation.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import type { RepairDriver } from "./repairDriver.ts"
import type { RepairModels } from "./repairRoles.ts"
import type { RepairStopHold } from "./repairStopHold.ts"
import type { CommandRequest } from "./sessions.ts"
import type { FactoryConfig } from "./types.ts"

/** Where a repair records the role sessions it spawns; a stop interrupts the ones still recorded. */
type RepairTracking = Omit<TrackedSessionDeps, "api">

interface RepairRun {
  busy: boolean
  cancellation: AbortController
  root: string
  prompt: CommandRequest["prompt"]
  tracking: RepairTracking
  config?: FactoryConfig
  models?: RepairModels
  /** The plans an automatic repair names itself; its request text is then never read for plans. */
  scope?: readonly string[]
  /** Plans the host verifies after review regardless of reviewer targets, fixed at admission. */
  targets?: string[]
  /** The unapproved planning batch repaired in place of published plans, fixed at admission. */
  draft?: PlanningRecord
  /** The toolchains every repair role's shell keeps: the targets' declared ones, fixed at admission. */
  toolchains?: string[]
  driver?: RepairDriver
  /** The locks and stop watch a repair a person started holds over its published targets, from admission. */
  hold?: RepairStopHold
  /** What the owner does when a person's stop reaches the repair's plans; set before admission. */
  whenStopped?: (reason: string) => void
  cardSettled?: boolean
  /** The repair on the Now view, from its acceptance to its end. */
  operation?: Operation
  /** Set while the repair is being admitted, whose own end then settles the operation. */
  admitting?: boolean
  /** Set when a person's stop reached the repair, which then leaves no outcome. */
  stoppedByPerson?: boolean
}

/** A run whose admission settled every input its repair driver needs. */
type AdmittedRun = RepairRun & Required<Pick<RepairRun, "config" | "models" | "targets">>

/** Whether admission settled every driver input of `run`. */
function admitted(run: RepairRun | undefined): run is AdmittedRun {
  return Boolean(run?.config && run.models && run.targets)
}

/** The checkout repair roles work in: the planning batch's own checkout, else the invoking root. */
function checkoutOf(run: Pick<RepairRun, "root" | "draft">): string {
  return run.draft?.directory ?? run.root
}

export type { AdmittedRun, RepairRun, RepairTracking }
export { admitted, checkoutOf }
