/** Run checkpoint types: resumable task and integration state persisted in the run's gitignored checkpoint. */

import type { DeliveryRecord } from "./deliveryRecord.ts"
import type {
  INVOKING_SESSION_ID_KEY,
  ORCHESTRATOR_SESSION_ID_KEY,
  REVIEWER_SESSION_ID_KEY,
} from "./externalKeys.ts"
import type { VerificationTotals } from "./runTiming.ts"
import type { TokenStages, TokenTotals } from "./tokenUsage.ts"
import type { Finding, ImplementationRole, Verdict } from "./types.ts"

/** Latest implementation context, retained across verification and checkpoint resumes. */
interface TaskImplementation {
  role: ImplementationRole
  report: string
  /** The work and contract this turn started from ({@link TaskCheckpoint.rejectedWork}'s identity). */
  workAtStart?: string
}

/** Every stage a failed implementation can be recorded at; the single source for `DeveloperFailure["stage"]`. */
export const DEVELOPER_FAILURE_STAGES = ["develop", "gate", "review"] as const

/** One failed implementation's worker report and host-verified evidence. */
export interface DeveloperFailure {
  stage: (typeof DEVELOPER_FAILURE_STAGES)[number]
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

/**
 * Every run checkpoint phase; the single source for `Checkpoint["phase"]`. `review` is a delivered
 * plan whose request awaits its merge: no process owns it, it is not failed and not landed.
 */
export const CHECKPOINT_PHASES = [
  "registered",
  "running",
  "stopping",
  "stopped",
  "integrating",
  "landed",
  "failed",
  "review",
] as const

/** Checkpoint phases a run holds only while its owner is live. */
export const ACTIVE_RUN_PHASES: ReadonlySet<Checkpoint["phase"]> = new Set([
  "running",
  "stopping",
  "integrating",
])

/** Resumable task lifecycle and retry counters within a run's gitignored checkpoint. */
/** One review round's delivered scope verdicts and the key of the inputs they were judged under. */
export interface ReviewRoundVerdicts {
  /** Digest of the round's packet inputs; verdicts under another key are never reused. */
  key: string
  /**
   * Each delivered scope's verdict, by scope id. A checkpoint saved before the reviewer's word was kept
   * holds verdicts without one; such a verdict is never reused, and its scope is judged again.
   */
  verdicts: Record<
    string,
    Pick<Verdict, "findings" | "resolved"> & Partial<Pick<Verdict, "verdict">>
  >
}

/**
 * Work under way in the plan checkout that nothing has accepted yet, a plan gate correction unless
 * `fix` says otherwise: `kept` is the one commit of the plan branch its discard returns to.
 */
export interface PlanCorrectionRecord {
  kept: string
  /** Set when the work is a gate's approved fix, which the host runs and commits itself. */
  fix?: true
  /** Set when a plan-amendment escalation is under way in the integration checkout. */
  amendment?: true
}

/**
 * A task checkout the host left as it found it: `head` is the commit of the snapshot it had vouched
 * for, and `reason` says what changed the checkout.
 */
export interface LeftCheckoutRecord {
  head: string
  reason: string
  /**
   * The role session the host could not confirm stopped, which may still write in the checkout. The
   * run that set a mark naming one never clears it; a later run or recovery does, under the run lock.
   */
  session?: string
}

/** A defect class led by its first report, with the class's highest severity and each other report kept intact. */
export interface LedgerFinding extends Finding {
  additionalReports?: Finding[]
}

export interface TaskCheckpoint {
  stage: (typeof TASK_STAGES)[number]
  /** Shared implementation-failure count (legacy field name), including assigned architect corrections. */
  developerFailureCount?: number
  developerFailures?: DeveloperFailure[]
  implementation?: TaskImplementation
  /** Once true, no further developer is authorized, even after a retry of the failed task. */
  architectTakenOver?: boolean
  /**
   * The fingerprint of each failure a retry of this task was granted for. It survives retries and
   * repairs, so a failure that keeps recurring is refused rather than retried again, and restarts
   * only when a repair's replay proves the failure fixed or the retry gains a landed dependency.
   */
  retryFailures?: string[]
  /**
   * The work and approved contract the task last failed on. A repair that changes neither leaves
   * the same blocker, however the roles worded the failure.
   */
  failedWork?: string
  /** The work and approved contract independent review last rejected; survives a retry, and any change to either supersedes it. */
  rejectedWork?: string
  /**
   * The task review's ledger: every open defect class of this attempt's rejected rounds, so a
   * later round judges them and raises a new defect class only on what changed since; a class is retired
   * only when the reviewer says it is resolved. Cleared on acceptance; a retry of the failed task keeps it.
   */
  reviewLedger?: LedgerFinding[]
  /**
   * The scope verdicts a review round has delivered under one set of inputs, keyed by the scope. A
   * round interrupted by a stop or a resume reuses them when its inputs are unchanged, so only the
   * scopes it has not judged are judged again; the round's verdict clears them, and so does a
   * reviewer's change of the read-only checkout, after which every scope is judged again.
   */
  reviewRound?: ReviewRoundVerdicts
  /**
   * Set when the host cannot verify cleanup after a read-only role or a gate fix, or cannot
   * confirm the role's session stopped. Nothing is committed there while it is set, by this run or a later one, and only a
   * checkout proven clean at `head` clears it.
   */
  checkoutLeft?: LeftCheckoutRecord
  /** The snapshot the last rejected task review judged; the next round reviews the changes since it. */
  reviewRejectedHead?: string
  /** Whether the snapshot the last rejected review judged was judged in full, so no range of it went unreviewed. */
  reviewRejectedWhole?: boolean
  /**
   * The ruling of a plan amendment architect that left the record unchanged when the implementing
   * architect stood by work the review rejected. The next review round is told of it and clears it.
   */
  reviewDispute?: string
  /** The work and contract a dispute already took to a fresh review; the same work rejected again is not disputed twice. */
  disputedWork?: string
  /** Correction passes a takeover architect spent after failed attempts; reset only by an explicit retry of the failed task. */
  architectCorrections?: number
  /** Architect consultations that found a viable developer path; reset only by an explicit retry of the failed task. */
  consultations?: number
  /**
   * Corrections granted outside the retry budget because every open review finding was minor;
   * reset only by an explicit retry of the failed task.
   */
  minorCorrections?: number
  /** Plan-amendment escalations this task spent; reset only by an explicit retry of the failed task. */
  amendmentAttempts?: number
  /**
   * Amendments that only added toolchains, refunded from {@link amendmentAttempts} because a missing
   * program is the environment, not the contract; bounded so they cannot repeat without end.
   */
  toolchainAmendments?: number
  /**
   * The implementer's latest update for the people who follow the plan's work, kept from its report,
   * made one printable line and bounded. They are told it once the task lands, never before.
   */
  update?: string
  /** Whether the plan's followers were told that this task landed, so a landing reached again tells them nothing. */
  followersTold?: boolean
  /**
   * Task-cumulative, resume-surviving budget of fresh-session restarts used for
   * lost or silent role sessions, reset only by an explicit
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
  /** The coordinator session of a checkpoint saved while one drove each task; nothing reads it. */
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
  /** The host must be fixed before a person resumes this run. No automatic repair can fix it. */
  fatalHostFault?: true
  /**
   * The failing checks' own bounded output behind {@link Checkpoint.failureReason}, such as a failed
   * final plan gate's, so an automatic repair starts from the diagnostics instead of a gate's name.
   */
  failureEvidence?: string
  /** The final gates' repair identity before their output was shortened for display. */
  finalGateFingerprint?: string
  /**
   * Corrections of failing final plan gates this run has spent, kept across resumes; a repair
   * gives the budget back.
   */
  planGateCorrections?: number
  /**
   * The plan gate correction or the gate's approved fix under way: the plan-branch head it started
   * from, saved before the correction's architect starts or the fix runs, and cleared once the work
   * is accepted or the plan checkout is proven back at that head. While it is set the plan checkout
   * may hold work nothing accepted, so nothing is committed there, and the next run or recovery
   * returns the checkout to that head first.
   */
  planCorrection?: PlanCorrectionRecord
  /** Elapsed milliseconds of the last whole landing sweep, used to decide whether to sweep again. */
  planTierMs?: number
  /** Verification work of the most recent invocation, as of its latest checkpoint save. */
  verification?: VerificationTotals
  /** Tokens spent by integration review, fix and amendment sessions, cumulative across resumes. */
  integrationTokens?: TokenTotals
  /** {@link Checkpoint.integrationTokens} split by the stage that spent them. */
  integrationTokenStages?: TokenStages
  /** The request the plan was delivered as; present in every `review` checkpoint. */
  delivery?: DeliveryRecord
  tasks: Record<string, TaskCheckpoint>
}
