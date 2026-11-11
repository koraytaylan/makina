import {
  CHECKPOINT_PHASES,
  type Checkpoint,
  DEVELOPER_FAILURE_STAGES,
  TASK_STAGES,
} from "./checkpointTypes.ts"
import { OBJECT_ID_PATTERN } from "./gitRepository.ts"
import {
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isOptionalString,
  isPlainRecord,
} from "./record.ts"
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
    optionalTokens(record.integrationTokens) &&
    optionalTokenStages(record.integrationTokenStages) &&
    optionalOid(record.planApproved) &&
    optionalSessionId(record.invokingSessionID) &&
    validIntegrationProgress(record.integration) &&
    Object.values(record.tasks).every(validTaskCheckpoint)
  )
}

function validIntegrationProgress(value: unknown): boolean {
  if (value === undefined) {
    return true
  }
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    ["rounds", "stalled"].every((key) => isNonNegativeSafeInteger(record[key])) &&
    ["lastFindings", "sessionRecoveries", "reviewRecoveries", "amendmentAttempts"].every((key) =>
      optionalCount(record[key]),
    ) &&
    optionalOid(record.reviewedHead) &&
    (record.openFindings === undefined ||
      (Array.isArray(record.openFindings) && record.openFindings.every(validCheckpointFinding))) &&
    isOptionalString(record.lastDetail) &&
    (record.pendingFix === undefined || typeof record.pendingFix === "boolean")
  )
}

function validCheckpointFinding(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    typeof record.title === "string" &&
    record.title.trim() !== "" &&
    (record.severity === undefined || memberOf(SEVERITY_SET, record.severity)) &&
    ["file", "note", "fix"].every((key) => isOptionalString(record[key])) &&
    (record.planRecord === undefined || record.planRecord === true)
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
    (record.reviewLedger === undefined ||
      (Array.isArray(record.reviewLedger) && record.reviewLedger.every(validCheckpointFinding))) &&
    optionalCount(record.reviewRecoveries) &&
    optionalOid(record.reviewRejectedHead) &&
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
    typeof record.instructions === "string" &&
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
    ["instructions", "report", "evidence"].every((key) => typeof record[key] === "string") &&
    isOptionalString(record.consultation)
  )
}

export { validCheckpoint }
