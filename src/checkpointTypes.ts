/** Run checkpoint types: resumable task and integration state persisted in the run's gitignored checkpoint. */

import type {
  INVOKING_SESSION_ID_KEY,
  ORCHESTRATOR_SESSION_ID_KEY,
  REVIEWER_SESSION_ID_KEY,
} from "./externalKeys.ts"
import type { TokenStages, TokenTotals } from "./tokenUsage.ts"
import type { Finding, ImplementationRole } from "./types.ts"

/** Latest implementation context, retained across verification and checkpoint resumes. */
interface TaskImplementation {
  role: ImplementationRole
  instructions: string
  report: string
  /** The work and contract this turn started from ({@link TaskCheckpoint.rejectedWork}'s identity). */
  workAtStart?: string
}

/** Every stage a failed implementation can be recorded at; the single source for `DeveloperFailure["stage"]`. */
export const DEVELOPER_FAILURE_STAGES = ["develop", "gate", "review"] as const

/** One failed implementation's instructions, worker report, and host-verified evidence. */
export interface DeveloperFailure {
  stage: (typeof DEVELOPER_FAILURE_STAGES)[number]
  instructions: string
  report: string
  evidence: string
  /** The architect's one-shot verdict on this failure, when the host consulted one before escalating. */
  consultation?: string
}

/** Every resumable task stage; the single source for `TaskCheckpoint["stage"]`. */
export const TASK_STAGES = [
  "registered",
  "develop",
  "architect",
  "gate",
  "review",
  "land",
  "done",
  "failed",
] as const

/** Every run checkpoint phase; the single source for `Checkpoint["phase"]`. */
export const CHECKPOINT_PHASES = [
  "registered",
  "running",
  "stopping",
  "stopped",
  "integrating",
  "landed",
  "failed",
] as const

/** Resumable task lifecycle and retry counters within a run's gitignored checkpoint. */
export interface TaskCheckpoint {
  stage: (typeof TASK_STAGES)[number]
  /** Shared implementation-failure count (legacy field name), including assigned architect corrections. */
  developerFailureCount?: number
  developerFailures?: DeveloperFailure[]
  implementation?: TaskImplementation
  /** Once true, no further developer is authorized, even after a retry of the failed task. */
  architectTakenOver?: boolean
  /** The work and approved contract independent review last rejected; survives a retry, and any change to either supersedes it. */
  rejectedWork?: string
  /**
   * The task review's ledger: every blocking finding of this attempt's rejected rounds, compacted, so a
   * later round judges them and raises a new defect class only on what changed since; a class is retired
   * only when the reviewer says it is resolved. Cleared on acceptance; a retry of the failed task keeps it.
   */
  reviewLedger?: Finding[]
  /** The snapshot the last rejected task review judged; the next round reviews the changes since it. */
  reviewRejectedHead?: string
  /** Correction passes a takeover architect spent after failed attempts; reset only by an explicit retry of the failed task. */
  architectCorrections?: number
  /** Architect consultations that found a viable developer path; reset only by an explicit retry of the failed task. */
  consultations?: number
  /** Plan-amendment escalations this task spent; reset only by an explicit retry of the failed task. */
  amendmentAttempts?: number
  /**
   * Amendments that only added toolchains, refunded from {@link amendmentAttempts} because a missing
   * program is the environment, not the contract; bounded so they cannot repeat without end.
   */
  toolchainAmendments?: number
  /**
   * Task-cumulative, resume-surviving budget of fresh-session restarts used for
   * lost or silent role sessions and coordinators, reset only by an explicit
   * retry of a failed task; it never consumes the developer retry budget.
   */
  transientRetries: number
  /** Gate failures recorded; a diagnostic counter, not a budget. */
  gateAttempts: number
  /**
   * Gate failures returned to the live implementation session for correction
   * in place, bounded by the `gate_corrections` cap; reset only by an explicit
   * retry of the failed task.
   */
  gateCorrections?: number
  /** Last failed gate signature; repeated identical failures stop rather than spend another worker. */
  gateFailureFingerprint?: string
  /** Concise terminal cause relayed to the main chat instead of a generic failure message. */
  failureReason?: string
  /** Review failures recorded; a diagnostic counter, not a budget. */
  reviewAttempts: number
  /**
   * Fresh review rounds the host spent on the same snapshot after a round's scopes delivered no
   * verdict; reset by a round that covered its ranges. A delivery failure is not a defect, so it
   * is retried before an architect is asked to resolve it.
   */
  reviewRecoveries?: number
  mergeAttempts: number
  worktree: string
  branch: string
  /** The task commit OID recorded in merged_as at landing. */
  landingOid?: string
  /** Unix time in milliseconds the task first started; kept across resumes and retries. */
  startedAt?: number
  /** Unix time in milliseconds the task last landed or failed; absent while it is live or stopped. */
  finishedAt?: number
  /** Tokens spent by this task's role sessions, cumulative across retries and resumes. */
  tokens?: TokenTotals
  /** {@link TaskCheckpoint.tokens} split by the stage that spent them. */
  tokenStages?: TokenStages
  [REVIEWER_SESSION_ID_KEY]?: string
  /** Latest task coordinator; retries create a fresh conversation while retaining prior transcripts. */
  [ORCHESTRATOR_SESSION_ID_KEY]?: string
}

/** Persisted run snapshot used to resume work and drive the dashboard, not a plan record. */
export interface Checkpoint {
  slug: string
  planDir: string
  baseBranch: string
  /** Approved starting revision used to detect unauthorized plan-record changes. */
  base: string
  /**
   * Latest authorized plan-record revision. Absent for a run that has not
   * amended the approved plan; recovery and record repair then use `base`.
   */
  planApproved?: string
  phase: (typeof CHECKPOINT_PHASES)[number]
  planBranch: string
  integrationWorktree: string
  /** Unix time in milliseconds. */
  startedAt: number
  /** Unix time in milliseconds, refreshed when saving a snapshot. */
  updatedAt: number
  /** Session that launched /makina-implement; reused by dashboard resume. */
  [INVOKING_SESSION_ID_KEY]?: string
  /** Why the last run stopped, preserved for the final report and dashboard. */
  stopReason?: string
  /** Last terminal failure detail, preserved for diagnosis outside the chat report. */
  failureReason?: string
  /** Integration review effort persisted across interruptions and resumes. */
  integration?: IntegrationProgress
  /** Tokens spent by integration review, fix and amendment sessions, cumulative across resumes. */
  integrationTokens?: TokenTotals
  /** {@link Checkpoint.integrationTokens} split by the stage that spent them. */
  integrationTokenStages?: TokenStages
  tasks: Record<string, TaskCheckpoint>
}

/** Review rounds already spent and consecutive rounds without converging findings. */
export interface IntegrationProgress {
  rounds: number
  stalled: number
  /** Best blocking (blocker or major) finding count from a complete review; a later round must reduce it to count as progress. */
  lastFindings?: number
  /** Last review/fix action, so a stop or failure can name what prevented landing. */
  lastDetail?: string
  /** Consecutive rounds restarted because a bound role session disappeared. */
  sessionRecoveries?: number
  /** Head covered by the last complete independent review; later rounds review only the delta. */
  reviewedHead?: string
  /** Findings the current fix pass is resolving; the delta reviewer verifies each one. */
  openFindings?: Finding[]
  /** Consecutive review restarts after a round supplied no valid verdict. */
  reviewRecoveries?: number
  /** Protected-record amendment escalations already spent; one per run avoids loops. */
  amendmentAttempts?: number
  /** A fix committed after a complete review awaits the next complete review's judgment. */
  pendingFix?: boolean
}
