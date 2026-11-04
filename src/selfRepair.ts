/**
 * Keep a failed implementation run going: a run that settles failed is
 * repaired by the host-driven repair workflow under the plan owner's standing,
 * intent-preserving authorization, then admitted again, and this repeats until
 * a run settles without failing. A run that failed only because a role turn
 * failed in delivery is first admitted again directly, without a repair. Only a stop, a plugin unload, or a fatal
 * host fault (disk, memory or file-system integrity) ends the loop.
 */

import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { PLAN_AUTHORIZATION_RECORD } from "./planPaths.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import { TransientError } from "./transientError.ts"

/** Earlier attempts quoted in a repair request; older ones are summarized by count. */
const MAX_QUOTED_ATTEMPTS = 5

/**
 * Host faults no model work can repair: the disk, memory or file system itself
 * failed, so retrying would only repeat the fault.
 */
const FATAL_ERROR_CODES: ReadonlySet<string> = new Set([
  "EIO",
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "ENOMEM",
])

/** Nesting followed through `cause` and `AggregateError.errors` when classifying a fault. */
const MAX_FAULT_DEPTH = 4

/** Whether `error`, or an error it wraps (through `cause` and aggregates), satisfies `matches`. */
function someWrappedError(error: unknown, matches: (error: Error) => boolean, depth = 0): boolean {
  if (!(error instanceof Error) || depth > MAX_FAULT_DEPTH) {
    return false
  }
  if (matches(error)) {
    return true
  }
  // A turn failure is classified by its own diagnostic; the provider error it carries is evidence only.
  if (error instanceof SessionTurnError) {
    return false
  }
  const nested: unknown[] = [error.cause]
  if (error instanceof AggregateError) {
    nested.push(...error.errors)
  }
  return nested.some((inner) => someWrappedError(inner, matches, depth + 1))
}

/** Whether `error` is a fatal host fault by its errno code. */
function hasFatalCode(error: Error): boolean {
  const { code } = error as NodeJS.ErrnoException
  return code !== undefined && FATAL_ERROR_CODES.has(code)
}

/** Wait between repair attempts: none before the first, then doubling up to the cap. */
function repairBackoff(attempt: number): number {
  if (attempt === 0) {
    return 0
  }
  return Math.min(SELF_REPAIR_BACKOFF_MS * 2 ** (attempt - 1), MAX_SELF_REPAIR_BACKOFF_MS)
}

/** One earlier attempt's outcome, quoted to the next repair architect. */
interface RepairAttempt {
  cause: string
  outcome: string
}

/** A repaired run the host admitted again, with its outcome. */
interface ResumedRun {
  outcome: Promise<string>
}

/** Earlier attempts for the repair request, the latest quoted in full; empty before the first retry. */
function attemptHistory(attempts: readonly RepairAttempt[]): string {
  if (attempts.length === 0) {
    return ""
  }
  const quoted = attempts.slice(-MAX_QUOTED_ATTEMPTS)
  const omitted = attempts.length - quoted.length
  const history = quoted
    .map(
      (attempt, index) =>
        `${omitted + index + 1}. Blocker: ${excerpt(attempt.cause, MAX_ROLE_SUMMARY_CHARACTERS)}\n   Outcome: ${excerpt(attempt.outcome, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    )
    .join("\n")
  let count = `${attempts.length}`
  if (omitted > 0) {
    count += `, the last ${quoted.length} quoted`
  }
  return `\n\n# Earlier automatic repair attempts (${count})\n${history}\nDo not repeat an approach these attempts show fails.`
}

/**
 * Admit a run that failed on a role delivery failure again without a repair: the
 * admitted run, or REPEAT with the refusal recorded so the repair loop takes over.
 */
async function resumeWithoutRepair(
  options: SelfRepairOptions,
  attempts: RepairAttempt[],
): Promise<ResumedRun | typeof REPEAT> {
  const { planPath, cause, log } = options
  await options
    .notice(
      `Makina is resuming the run of ${planPath} directly: it failed because a role session's turn failed, which no plan repair addresses. Failure: ${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    )
    .catch((error: unknown) => log(`makina self-repair notice failed: ${errorMessage(error)}`))
  const admission = await options.resume()
  if ("outcome" in admission) {
    log(`makina resumed ${planPath} directly after a role session failure`)
    return admission
  }
  attempts.push({ cause, outcome: `resuming directly was refused: ${admission.refused}` })
  return REPEAT
}

/**
 * The repair request: the failure to repair, earlier attempts, and the plan
 * owner's standing authorization, which preserves the plan's objective and
 * never covers a material scope or user-visible behavior change.
 */
export function selfRepairInstructions(input: {
  planPath: string
  cause: string
  attempts: readonly RepairAttempt[]
}): string {
  const { planPath, cause, attempts } = input
  const earlier = attemptHistory(attempts)
  return `Repair the implementation run of plan ${planPath}, which stopped on this blocker:
${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}${earlier}

# Standing authorization from the plan owner
The plan owner authorizes this automatic repair to remove whatever keeps the run of ${planPath} from completing, including correcting an approved requirement, derived bound or plan record that is contradictory, infeasible, erroneous or contradicted by the shipped code, provided the correction preserves the plan's objective and safety constraints. Record every corrected requirement in the plan's ${PLAN_AUTHORIZATION_RECORD}: the superseded requirement, the contradiction, the source-backed correction and its executable witness, citing this standing authorization. A material scope or user-visible behavior change is not authorized: choose the correction closest to the plan's objective instead.
The host resumes the run automatically once an independent review accepts this repair, so make the run resumable and do not start implementation yourself.`
}

/** How one admission of the repaired run settled. */
export type SelfRepairAdmission = ResumedRun | { refused: string }

export interface SelfRepairOptions {
  planPath: string
  /** The blocker the failed run reported. */
  cause: string
  /** Repair the plan; resolves with the host-verified result, rejects when the repair did not close. */
  repair: (instructions: string, signal: AbortSignal) => Promise<string>
  /** Admit the repaired run again. */
  resume: () => Promise<SelfRepairAdmission>
  notice: (text: string) => Promise<void>
  log: (message: string) => void
  /** A stop marker or plugin unload; it ends the loop without another attempt. */
  signal: AbortSignal
  /** Abortable sleep, resolving early when the signal aborts. */
  delay: (milliseconds: number, signal: AbortSignal) => Promise<void>
  /**
   * The run failed on a role delivery failure ({@link isRoleDeliveryFailure}):
   * admit it again once before any repair, which only follows if that admission is refused.
   */
  resumeFirst?: boolean
}

/**
 * Whether a settled run's thrown error is a fatal host fault that ends the run
 * as failed instead of starting an automatic repair.
 */
export function isFatalRunFault(error: unknown): boolean {
  return someWrappedError(error, hasFatalCode)
}

/**
 * Whether a failed run is resumed directly before any repair: its thrown error
 * is a role delivery failure ({@link isRoleDeliveryFailure}) and the failed run
 * was not itself such a direct resume, so a delivery failure that recurs right
 * after one is repaired instead of resumed again.
 */
export function resumesDirectly(error: unknown, resumedDirectly: boolean): boolean {
  return !resumedDirectly && isRoleDeliveryFailure(error)
}

/**
 * Whether a settled run's thrown error is a role turn that failed in delivery
 * (a turn deadline, a compaction or provider failure, retries exhausted) rather
 * than a judged plan or implementation outcome: no plan repair can address it,
 * so the run is admitted again directly before any repair is attempted.
 */
export function isRoleDeliveryFailure(error: unknown): boolean {
  return someWrappedError(
    error,
    (inner) => inner instanceof TransientError && !(inner instanceof SessionInterruptedError),
  )
}

/**
 * Repair the failed run and admit it again, repeating with backoff and the
 * growing attempt history until an admission starts the run. Resolves with the
 * admitted run, or `undefined` once the signal aborted.
 */
export function repairUntilResumed(options: SelfRepairOptions): Promise<ResumedRun | undefined> {
  const { planPath, signal, log } = options
  const attempts: RepairAttempt[] = []
  let { cause } = options
  return repeatSequentially(async (attempt): Promise<ResumedRun | undefined | typeof REPEAT> => {
    if (attempt === 0 && options.resumeFirst) {
      return resumeWithoutRepair(options, attempts)
    }
    await options.delay(repairBackoff(attempt), signal)
    if (signal.aborted) {
      return
    }
    await options
      .notice(
        `Makina is repairing the run of ${planPath} automatically (attempt ${attempt + 1}) and resumes it once an independent review accepts the repair. Blocker: ${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}`,
      )
      .catch((error: unknown) => log(`makina self-repair notice failed: ${errorMessage(error)}`))
    const instructions = selfRepairInstructions({ planPath, cause, attempts })
    let repaired: string
    try {
      repaired = await options.repair(instructions, signal)
    } catch (error) {
      attempts.push({ cause, outcome: `the repair did not close: ${errorMessage(error)}` })
      log(`makina self-repair of ${planPath} did not close: ${errorMessage(error)}`)
      return REPEAT
    }
    if (signal.aborted) {
      return
    }
    const admission = await options.resume()
    if ("outcome" in admission) {
      log(
        `makina resumed ${planPath} after automatic repair: ${excerpt(repaired, MAX_ROLE_SUMMARY_CHARACTERS)}`,
      )
      return admission
    }
    attempts.push({
      cause,
      outcome: `the repair was accepted but resuming was refused: ${admission.refused}`,
    })
    cause = admission.refused
    return REPEAT
  })
}

/** Delay before the second repair attempt; each later attempt doubles it up to the cap. */
export const SELF_REPAIR_BACKOFF_MS = 60_000

/** Longest wait between repair attempts, so an outage is retried twice an hour. */
export const MAX_SELF_REPAIR_BACKOFF_MS = 1_800_000
