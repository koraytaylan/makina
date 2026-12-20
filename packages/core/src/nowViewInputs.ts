/** What `nowView` is built from: data already loaded, so the function is pure and needs no repository. */
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { DashboardWork } from "./dashboardWork.ts"
import type { IntakeRecord, IntakeSourceKind } from "./intakeRecordShape.ts"
import type { FactoryActivity } from "./progress.ts"
import type { StageRecord } from "./stageRecord.ts"
import type { ApprovalMode, PlanFilter } from "./types.ts"
import type { WatchView } from "./watchView.ts"
import type { StoredWorkCard } from "./workCards.ts"
import type { TrackerDestination } from "./workSource.ts"

/**
 * What a host read of one plan's run: its activity snapshot (read only for a run that integrates or
 * starts), its stage record (the cards of its tasks, its integration and its repair, with their agents
 * and logs) and why either could not be read.
 */
interface NowRunInput {
  readonly slug: string
  readonly activity?: FactoryActivity
  readonly record?: StageRecord
  readonly writerLive?: boolean
  readonly error?: string
}

/** The fields of an intake record the view reads. */
type NowIntake = Pick<
  IntakeRecord,
  | "source"
  | "key"
  | "url"
  | "title"
  | "state"
  | "branch"
  | "plans"
  | "parts"
  | "left"
  | "leftReasons"
  | "cause"
  | "approvalRetry"
  | "closeRetry"
  | "partsRetry"
> & {
  readonly destination: TrackerDestination
  /** When the record was last saved: how long a `ready` item has waited for approval. */
  readonly savedAt?: number
}

/** The settings the view reads, none of which holds a token. */
interface NowSettings {
  /** Whether a finished plan is delivered as a request, so a run rests in review. */
  readonly delivers: boolean
  /** The work the settings select, in words (`sourceSelection`). */
  readonly selection: string
  readonly planFilter?: PlanFilter
  readonly source?: IntakeSourceKind
  /** The `[source]` table's `approve`; absent with no tracker. */
  readonly approves?: ApprovalMode
  /** Completing the plan leaves the tracker state unchanged. */
  readonly skipsTrackerCompletion?: boolean
}

/** Everything the view reads. */
interface NowViewInputs {
  readonly plans: readonly DashboardPlan[]
  readonly runs: readonly NowRunInput[]
  readonly intake: readonly NowIntake[]
  /** The intake scan could not establish all of the queue's records. */
  readonly intakeIncomplete?: true
  readonly workCards: readonly StoredWorkCard[]
  readonly watch: WatchView
  /** Whether auto mode is live in this checkout. */
  readonly auto: boolean
  /** Plans the active mode already tried. Null withholds predictions when its record is unreadable. */
  readonly attempted?: ReadonlySet<string> | null
  /** The targets of the plan approvals being proven in the background right now: a planning branch, or a legacy draft as `legacy/<name>`. */
  readonly approving: readonly string[]
  /** The tracker's work, absent when the settings name no tracker. */
  readonly work?: DashboardWork
  readonly settings: NowSettings
  /** What could not be read, as lines; the view carries them to a host. */
  readonly failures: readonly string[]
}

export type { NowIntake, NowRunInput, NowSettings, NowViewInputs }
