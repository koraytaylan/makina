/** One admitted repair's state: its request, coordinator, settled inputs, tracking and cancellation. */
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import type { RepairDriver } from "./repairDriver.ts"
import type { RepairModelRole } from "./repairRoles.ts"
import type { CommandRequest, SessionApi, SpawnOptions } from "./sessions.ts"
import type { FactoryConfig } from "./types.ts"

/** Where a repair records the role sessions it spawns; a stop interrupts the ones still recorded. */
type RepairTracking = Omit<TrackedSessionDeps, "api">

interface RepairRun {
  child?: string
  busy: boolean
  cancellation: AbortController
  root: string
  prompt: CommandRequest["prompt"]
  tracking: RepairTracking
  config?: FactoryConfig
  models?: Record<RepairModelRole, string>
  /** Plans the host verifies after review regardless of reviewer targets, fixed at admission. */
  targets?: string[]
  /** The unapproved planning batch repaired in place of published plans, fixed at admission. */
  draft?: PlanningRecord
  /** The toolchains every repair role's shell keeps: the targets' declared ones, fixed at admission. */
  toolchains?: string[]
  spawn?: SpawnOptions
  driver?: RepairDriver
}

/** A run whose admission settled every input the orchestration loop needs. */
type AdmittedRun = RepairRun & Required<Pick<RepairRun, "config" | "models" | "spawn" | "targets">>

/** Whether admission settled every orchestration input of `run`. */
function admitted(run: RepairRun | undefined): run is AdmittedRun {
  return Boolean(run?.config && run.models && run.spawn && run.targets)
}

/** The checkout repair roles work in: the planning batch's own checkout, else the invoking root. */
function checkoutOf(run: Pick<RepairRun, "root" | "draft">): string {
  return run.draft?.directory ?? run.root
}

/** The API and tracking one run's coordinator is spawned and finished through. */
function repairRunDeps(api: SessionApi, run: RepairRun): TrackedSessionDeps {
  return { api, ...run.tracking }
}

export type { AdmittedRun, RepairRun, RepairTracking }
export { admitted, checkoutOf, repairRunDeps }
