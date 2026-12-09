/** What one repair driver is bound to. */
import type { TrackedSessionDeps } from "./factoryRoleSessions.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import type { RepairStageReport } from "./repairCard.ts"
import type { RepairModels } from "./repairRoles.ts"
import type { PromptOptions, SessionApi } from "./sessions.ts"
import type { CardAgentSink } from "./taskStages.ts"
import type { FactoryConfig } from "./types.ts"

/** One repair scope and its pinned roles; workers never own acceptance or factory lifecycle state. */
interface RepairDriverOptions {
  api: SessionApi
  root: string
  /** The invoking conversation, which the workers are children of and which hears their milestones. */
  parentId: string
  brief: string
  config: FactoryConfig
  models: RepairModels
  turns: PromptOptions
  modelExists?: ReadinessModelLookup
  /**
   * Plans the host itself must verify after an independent ACCEPT, whatever
   * targets the reviewer names. Callers must supply the host-derived scope fixed
   * at admission (see {@link repairRequiredTargets}), so the driver never falls
   * back to reviewer-chosen or silently re-derived scope.
   */
  requiredTargets: readonly string[]
  /**
   * The unapproved planning batch this repair fixes (see {@link draftRepairScope}):
   * workers run in its planning checkout, and an ACCEPT marks that commit reviewed.
   */
  draft?: PlanningRecord
  /** The toolchains every worker's shell keeps, fixed at admission; absent keeps every home toolchain. */
  toolchains?: readonly string[]
  /** Records each worker this driver spawns, so a stop interrupts it immediately; absent records nothing. */
  tracking?: Omit<TrackedSessionDeps, "api">
  /** Reports each pass on the target plan's card. */
  reportStage?: RepairStageReport
  /** Reports each worker as an agent of the repair's card. */
  reportAgent?: CardAgentSink
}

export type { RepairDriverOptions }
