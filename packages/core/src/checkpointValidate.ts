import {
  CHECKPOINT_PHASES,
  type Checkpoint,
  DEVELOPER_FAILURE_STAGES,
  TASK_STAGES,
} from "./checkpointTypes.ts"
import { deliveryRecordIssue } from "./deliveryRecord.ts"
import { OBJECT_ID_PATTERN } from "./gitRepository.ts"
import {
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isOptionalString,
  isPlainRecord,
} from "./record.ts"
import { validVerificationTotals } from "./runTiming.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import { validTokenStages, validTokenTotals } from "./tokenUsage.ts"
import { isImplementationRole, SEVERITIES } from "./types.ts"

const CHECKPOINT_PHASE_SET: ReadonlySet<string> = new Set(CHECKPOINT_PHASES)

const TASK_STAGE_SET: ReadonlySet<string> = new Set(TASK_STAGES)

const DEVELOPER_FAILURE_STAGE_SET: ReadonlySet<string> = new Set(DEVELOPER_FAILURE_STAGES)

const SEVERITY_SET: ReadonlySet<string> = new Set(SEVERITIES)

/** Test membership of a closed literal set, rejecting non-string values. */
function memberOf(set: ReadonlySet<string>, value: unknown): boolean {
  return typeof value === "string" && set.has(value)
}

/** An optional persisted counter: absent, or a safe non-negative integer. */
function optionalCount(value: unknown): boolean {
  return value === undefined || isNonNegativeSafeInteger(value)
}

/** An optional persisted token tally: absent, or whole non-negative counters only. */
function optionalTokens(value: unknown): boolean {
  return value === undefined || validTokenTotals(value)
}

/** An optional persisted per-stage token tally: absent, or known stages with whole counters only. */
function optionalTokenStages(value: unknown): boolean {
  return value === undefined || validTokenStages(value)
}

/** An optional persisted Git object ID: absent, or a full SHA-1 or SHA-256 hex ID. */
function optionalOid(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && OBJECT_ID_PATTERN.test(value))
}

/** An optional persisted session ID: absent, or a non-empty string. */
function optionalSessionId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value !== "")
}

/**
 * An optional record of a plan gate correction or a gate's approved fix under way: absent, or
 * exactly the full object ID it keeps and, for a fix, that it is one.
 */
function optionalPlanCorrection(value: unknown): boolean {
  return (
    value === undefined ||
    (isPlainRecord(value) &&
      Object.keys(value).every((key) => key === "kept" || key === "fix" || key === "amendment") &&
      typeof value.kept === "string" &&
      OBJECT_ID_PATTERN.test(value.kept) &&
      (value.fix === undefined || value.fix === true) &&
      (value.amendment === undefined || value.amendment === true) &&
      !(value.fix === true && value.amendment === true))
  )
}

/**
 * An optional mark of a task checkout left as found: absent, or exactly its commit, its reason and,
 * when the host could not confirm a session stopped, that session's id.
 */
function optionalLeftCheckout(value: unknown): boolean {
  return (
    value === undefined ||
    (isPlainRecord(value) &&
      Object.keys(value).every((key) => key === "head" || key === "reason" || key === "session") &&
      typeof value.head === "string" &&
      OBJECT_ID_PATTERN.test(value.head) &&
      typeof value.reason === "string" &&
      optionalSessionId(value.session))
  )
}

/**
 * Why a checkpoint's delivery record is unsound, or undefined when it is: an absent record is sound
 * in every phase but `review`, which nothing could follow without one.
 */
function checkpointDeliveryIssue(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  if (value.delivery !== undefined) {
    return deliveryRecordIssue(value.delivery)
  }
  if (value.phase === "review") {
    return "a checkpoint in review has no delivery record"
  }
  return undefined
}

function validCheckpoint(value: unknown, slug: string): value is Checkpoint {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  const strings = ["planDir", "baseBranch", "planBranch", "integrationWorktree"]
  return (
    record.slug === slug &&
    strings.every((key) => typeof record[key] === "string" && record[key] !== "") &&
    // `base` is passed to Git as a revision, so only a full object ID is accepted:
    // a ref name could move and an option-shaped value could be parsed as a flag.
    typeof record.base === "string" &&
    OBJECT_ID_PATTERN.test(record.base) &&
    memberOf(CHECKPOINT_PHASE_SET, record.phase) &&
    isFiniteNumber(record.startedAt) &&
    isFiniteNumber(record.updatedAt) &&
    isPlainRecord(record.tasks) &&
    isOptionalString(record.stopReason) &&
    isOptionalString(record.failureReason) &&
    isOptionalString(record.failureEvidence) &&
    (record.finalGateFingerprint === undefined ||
      (typeof record.finalGateFingerprint === "string" &&
        DIGEST_PATTERN.test(record.finalGateFingerprint))) &&
    (record.fatalHostFault === undefined || record.fatalHostFault === true) &&
    optionalTokens(record.integrationTokens) &&
    optionalTokenStages(record.integrationTokenStages) &&
    optionalOid(record.planApproved) &&
    optionalCount(record.planGateCorrections) &&
    optionalPlanCorrection(record.planCorrection) &&
    optionalCount(record.planTierMs) &&
    (record.verification === undefined || validVerificationTotals(record.verification)) &&
    optionalSessionId(record.invokingSessionID) &&
    checkpointDeliveryIssue(record) === undefined &&
    Object.values(record.tasks).every(validTaskCheckpoint)
  )
}

function validCheckpointFinding(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    typeof record.title === "string" &&
    record.title.trim() !== "" &&
    (record.severity === undefined || memberOf(SEVERITY_SET, record.severity)) &&
    ["file", "note", "fix", "restates"].every((key) => isOptionalString(record[key])) &&
    (record.planRecord === undefined || record.planRecord === true)
  )
}

function validReviewReport(value: unknown): boolean {
  return validCheckpointFinding(value) && value.additionalReports === undefined
}

function validLedgerFinding(value: unknown): boolean {
  return (
    validCheckpointFinding(value) &&
    (value.additionalReports === undefined ||
      (Array.isArray(value.additionalReports) && value.additionalReports.every(validReviewReport)))
  )
}

function validReviewRound(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.key !== "string" || !isPlainRecord(value.verdicts)) {
    return false
  }
  return Object.values(value.verdicts).every(
    (verdict) =>
      isPlainRecord(verdict) &&
      (verdict.verdict === undefined ||
        verdict.verdict === "ACCEPT" ||
        verdict.verdict === "REJECT") &&
      Array.isArray(verdict.findings) &&
      verdict.findings.every(validReviewReport) &&
      (verdict.resolved === undefined ||
        (Array.isArray(verdict.resolved) &&
          verdict.resolved.every((id) => typeof id === "string"))),
  )
}

function validTaskCheckpoint(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  const counters = ["transientRetries", "gateAttempts", "reviewAttempts", "mergeAttempts"]
  return (
    memberOf(TASK_STAGE_SET, record.stage) &&
    typeof record.worktree === "string" &&
    typeof record.branch === "string" &&
    validDeveloperState(record) &&
    isOptionalString(record.gateFailureFingerprint) &&
    isOptionalString(record.rejectedWork) &&
    isOptionalString(record.failedWork) &&
    isOptionalString(record.reviewDispute) &&
    isOptionalString(record.disputedWork) &&
    isOptionalString(record.update) &&
    (record.followersTold === undefined || typeof record.followersTold === "boolean") &&
    (record.retryFailures === undefined ||
      (Array.isArray(record.retryFailures) &&
        record.retryFailures.every((fingerprint) => typeof fingerprint === "string"))) &&
    (record.reviewRound === undefined || validReviewRound(record.reviewRound)) &&
    (record.reviewLedger === undefined ||
      (Array.isArray(record.reviewLedger) && record.reviewLedger.every(validLedgerFinding))) &&
    optionalCount(record.reviewRecoveries) &&
    optionalCount(record.minorCorrections) &&
    optionalOid(record.reviewRejectedHead) &&
    optionalLeftCheckout(record.checkoutLeft) &&
    (record.reviewRejectedWhole === undefined || typeof record.reviewRejectedWhole === "boolean") &&
    isOptionalString(record.failureReason) &&
    optionalOid(record.landingOid) &&
    ["startedAt", "finishedAt"].every(
      (key) => record[key] === undefined || isFiniteNumber(record[key]),
    ) &&
    optionalTokens(record.tokens) &&
    optionalTokenStages(record.tokenStages) &&
    optionalSessionId(record.reviewerSessionID) &&
    optionalSessionId(record.orchestratorSessionID) &&
    counters.every((key) => isNonNegativeSafeInteger(record[key]))
  )
}

function validDeveloperState(record: Record<string, unknown>): boolean {
  if (
    !(
      optionalCount(record.developerFailureCount) &&
      optionalCount(record.amendmentAttempts) &&
      optionalCount(record.architectCorrections) &&
      optionalCount(record.consultations) &&
      optionalCount(record.gateCorrections) &&
      optionalCount(record.toolchainAmendments)
    )
  ) {
    return false
  }
  if (record.architectTakenOver !== undefined && typeof record.architectTakenOver !== "boolean") {
    return false
  }
  if (record.implementation !== undefined && !validImplementation(record.implementation)) {
    return false
  }
  const failures = record.developerFailures
  return (
    failures === undefined || (Array.isArray(failures) && failures.every(validDeveloperFailure))
  )
}

function validImplementation(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    isImplementationRole(record.role) &&
    // A checkpoint saved while a coordinator drove tasks carries its instructions; nothing reads them.
    isOptionalString(record.instructions) &&
    typeof record.report === "string" &&
    isOptionalString(record.workAtStart)
  )
}

function validDeveloperFailure(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    memberOf(DEVELOPER_FAILURE_STAGE_SET, record.stage) &&
    ["report", "evidence"].every((key) => typeof record[key] === "string") &&
    isOptionalString(record.instructions) &&
    isOptionalString(record.consultation)
  )
}

export { checkpointDeliveryIssue, validCheckpoint }
