/**
 * Keep a failed implementation run going: a run that settles failed is
 * repaired by the host-driven repair workflow under the plan owner's standing,
 * intent-preserving authorization, then admitted again, and this repeats until
 * a run settles without failing. A run that failed only because a role turn
 * failed in delivery is first admitted again directly, without a repair. Only a stop, a plugin unload, a fatal
 * host fault (disk, memory or file-system integrity) or {@link MAX_JUDGED_SELF_REPAIRS} spent without a task
 * landing or a new blocker ({@link refillOnProgress}) ends the loop.
 */

import type { Checkpoint } from "./checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME, REPAIR_COMMAND_NAME } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { PLAN_AUTHORIZATION_RECORD } from "./planPaths.ts"
import { formatDuration } from "./progress.ts"
import { isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { RepairNeedsAnswersError } from "./repairNeedsAnswersError.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { SessionContentFilterError } from "./sessionContentFilterError.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionRejectedError } from "./sessionRejectedError.ts"
import { SessionTruncatedError } from "./sessionTruncatedError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import { DIGEST_PATTERN, sha256Hex } from "./sha256.ts"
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

/** Find `error`, or an error it wraps (through `cause` and `AggregateError.errors`), matching `matches`. */
function findWrappedError<T extends Error>(
  error: unknown,
  matches: (error: Error) => error is T,
  depth = 0,
): T | undefined {
  if (!(error instanceof Error) || depth > MAX_FAULT_DEPTH) {
    return undefined
  }
  if (matches(error)) {
    return error
  }
  // A turn failure is classified by its own diagnostic; the provider error it carries is evidence only.
  if (error instanceof SessionTurnError) {
    return undefined
  }
  const nested: unknown[] = [error.cause]
  if (error instanceof AggregateError) {
    nested.push(...error.errors)
  }
  for (const inner of nested) {
    const found = findWrappedError(inner, matches, depth + 1)
    if (found !== undefined) {
      return found
    }
  }
  return undefined
}

/** Whether `error`, or an error it wraps (through `cause` and aggregates), satisfies `matches`. */
function someWrappedError(error: unknown, matches: (error: Error) => boolean): boolean {
  return (
    findWrappedError(error, (candidate): candidate is Error => matches(candidate)) !== undefined
  )
}

/** Whether `error` is a fatal host fault by its errno code. */
function hasFatalCode(error: Error): error is Error & { code: string } {
  const { code } = error as NodeJS.ErrnoException
  return code !== undefined && FATAL_ERROR_CODES.has(code)
}

/** Whether `error`, or an error it wraps, is a turn the provider rejected permanently. */
function isProviderRejection(error: unknown): boolean {
  return someWrappedError(error, (inner) => inner instanceof SessionRejectedError)
}

/** Wait between repair attempts: none before the first, then doubling up to the cap. */
function repairBackoff(attempt: number): number {
  if (attempt === 0) {
    return 0
  }
  return Math.min(SELF_REPAIR_BACKOFF_MS * 2 ** (attempt - 1), MAX_SELF_REPAIR_BACKOFF_MS)
}

/** Report a wait's note through the options' `reportWait`; a throw is logged, never raised. */
function reportRepairWait(options: SelfRepairOptions, note: string): void {
  try {
    options.reportWait?.(note)
  } catch (error) {
    options.log(`makina self-repair wait report failed: ${errorMessage(error)}`)
  }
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

/**
 * The loop gave up: the text says why recovery ended, and `rejected` that the
 * provider rejected the last repair permanently, which no other plan's run can get past either.
 */
interface RepairsExhausted {
  exhausted: string
  rejected?: true
}

/** Carry the system code on the outer error so later wrapping cannot bury it beyond the cause bound. */
function fatalRunError(
  error: unknown,
  context: { step: string } | { planPath: string },
): (Error & { code: string }) | undefined {
  const fault = findWrappedError(error, hasFatalCode)
  if (!fault) {
    return undefined
  }
  let detail = errorMessage(error)
  if (detail !== fault.message) {
    detail += `: ${fault.message}`
  }
  if ("step" in context) {
    detail = `${context.step}: ${detail}`
  } else {
    const { planPath } = context
    detail = `Recovery of ${planPath} stopped on a host fault (${fault.code}): ${excerpt(detail, MAX_ROLE_SUMMARY_CHARACTERS)}. Resolve the host problem before running /${IMPLEMENT_COMMAND_NAME} ${planPath} again.`
  }
  return Object.assign(new Error(detail, { cause: error }), { code: fault.code })
}

/** Preserve the underlying host fault even when a repair or admission wrapped it. */
function fatalRepairEnd(error: unknown, planPath: string): RepairsExhausted | undefined {
  const fault = fatalRunError(error, { planPath })
  if (fault) {
    return { exhausted: fault.message }
  }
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
): Promise<ResumedRun | RepairsExhausted | undefined | typeof REPEAT> {
  const { planPath, cause, log } = options
  await options
    .notice(
      `Makina is resuming the run of ${planPath} directly: it failed because a role session's turn failed, which no plan repair addresses. Failure: ${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    )
    .catch((error: unknown) => log(`makina self-repair notice failed: ${errorMessage(error)}`))
  if (options.signal.aborted) {
    return
  }
  const admission = await options.resume()
  if ("outcome" in admission) {
    log(`makina resumed ${planPath} directly after a role session failure`)
    return admission
  }
  if ("exhausted" in admission) {
    return admission
  }
  attempts.push({ cause, outcome: `resuming directly was refused: ${admission.refused}` })
  return REPEAT
}

/** What one repair loop has spent and what it is repairing now. */
interface RepairLoop {
  attempts: RepairAttempt[]
  cause: string
  budget: SelfRepairBudget
}

/** One repair and, when it closes, one admission; REPEAT with `loop` updated when either falls short. */
async function repairAndResume(
  options: SelfRepairOptions,
  loop: RepairLoop,
  attempt: number,
): Promise<ResumedRun | RepairsExhausted | undefined | typeof REPEAT> {
  const { planPath, signal, log } = options
  const { attempts, cause, budget } = loop
  await options
    .notice(
      `Makina is repairing the run of ${planPath} automatically (attempt ${attempt + 1}) and resumes it once an independent review accepts the repair. Blocker: ${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    )
    .catch((error: unknown) => log(`makina self-repair notice failed: ${errorMessage(error)}`))
  if (signal.aborted) {
    return
  }
  const instructions = selfRepairInstructions({ planPath, cause, attempts })
  let repaired: string
  try {
    repaired = await options.repair(instructions, signal)
  } catch (error) {
    if (signal.aborted) {
      return
    }
    const fatal = fatalRepairEnd(error, planPath)
    if (fatal) {
      return fatal
    }
    const needsAnswers = findWrappedError(
      error,
      (inner): inner is RepairNeedsAnswersError => inner instanceof RepairNeedsAnswersError,
    )
    if (needsAnswers !== undefined) {
      log(`makina self-repair of ${planPath} stopped for user answers`)
      return { exhausted: needsAnswers.message }
    }
    attempts.push({ cause, outcome: `the repair did not close: ${errorMessage(error)}` })
    if (!isRoleDeliveryFailure(error)) {
      budget.judged += 1
    }
    budget.rejected = isProviderRejection(error)
    log(`makina self-repair of ${planPath} did not close: ${errorMessage(error)}`)
    return REPEAT
  }
  if (signal.aborted) {
    return
  }
  budget.judged += 1
  budget.rejected = false
  const admission = await options.resume()
  if ("outcome" in admission) {
    log(
      `makina resumed ${planPath} after automatic repair: ${excerpt(repaired, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    )
    return admission
  }
  if ("exhausted" in admission) {
    return admission
  }
  attempts.push({
    cause,
    outcome: `the repair was accepted but resuming was refused: ${admission.refused}`,
  })
  loop.cause = admission.refused
  return REPEAT
}

/** What the spent budget says of the run's latest failures when they stopped on one blocker. */
function repeatedBlocker(budget: SelfRepairBudget): string {
  const runs = budget.sameBlockerRuns ?? 0
  if (runs < 2) {
    return ""
  }
  return ` (its last ${runs} failures stopped on the same blocker)`
}

/** A saved failure has both the streak and the fingerprints that govern refills. */
function validBlockerHistory(value: Record<string, unknown>): boolean {
  const { blockers, latestBlocker, sameBlockerRuns, newBlockerRefills = 0 } = value
  if (blockers === undefined) {
    return latestBlocker === undefined && sameBlockerRuns === undefined && newBlockerRefills === 0
  }
  return (
    Array.isArray(blockers) &&
    blockers.every((entry) => typeof entry === "string" && DIGEST_PATTERN.test(entry)) &&
    new Set(blockers).size === blockers.length &&
    blockers.includes(latestBlocker) &&
    isPositiveSafeInteger(sameBlockerRuns) &&
    isNonNegativeSafeInteger(newBlockerRefills) &&
    newBlockerRefills <= MAX_NEW_BLOCKER_REFILLS &&
    newBlockerRefills < blockers.length
  )
}

/** A failed repair belongs in the report without replacing the run blocker in the next architect's instructions. */
function exhaustedReport(
  { planPath, cause }: SelfRepairOptions,
  loop: RepairLoop,
): RepairsExhausted {
  const { budget, attempts } = loop
  const latest = attempts.at(-1)
  const lines = [
    `${countOf(MAX_JUDGED_SELF_REPAIRS, "automatic repair")} left the run of ${planPath} no closer to done${repeatedBlocker(budget)}.`,
  ]
  if (latest) {
    lines.push(`Run failure: ${excerpt(cause, MAX_ROLE_SUMMARY_CHARACTERS)}`)
  }
  lines.push(`Last blocker: ${excerpt(latest?.outcome ?? cause, MAX_ROLE_SUMMARY_CHARACTERS)}`)
  if (budget.rejected) {
    lines.push(
      `Resolve the provider problem, then run /${IMPLEMENT_COMMAND_NAME} ${planPath} again.`,
    )
    return { exhausted: lines.join("\n"), rejected: true }
  }
  lines.push(
    `Run /${REPAIR_COMMAND_NAME} ${planPath} followed by what to change, or /${IMPLEMENT_COMMAND_NAME} ${planPath} to retry as it is.`,
  )
  return { exhausted: lines.join("\n") }
}

/**
 * The repair request: the failure to repair, earlier attempts, and the plan
 * owner's standing authorization, which covers correcting a requirement and
 * adding the tasks and dependencies a plan lacks to reach its own bounds,
 * preserves the plan's objective and never covers a material scope or
 * user-visible behavior change.
 */
export function selfRepairInstructions(input: {
  planPath: string
  cause: string
  attempts: readonly RepairAttempt[]
}): string {
  const { planPath, cause, attempts } = input
  const earlier = attemptHistory(attempts)
  return `Repair the implementation run of plan ${planPath}, which stopped on this blocker:
${excerpt(cause, MAX_BLOCKER_CHARACTERS)}${earlier}

# Standing authorization from the plan owner
The plan owner authorizes this automatic repair to remove whatever keeps the run of ${planPath} from completing, including correcting an approved requirement, derived bound or plan record that is contradictory, infeasible, erroneous or contradicted by the shipped code, provided the correction preserves the plan's objective and safety constraints. Record every corrected requirement in the plan's ${PLAN_AUTHORIZATION_RECORD}: the superseded requirement, the contradiction, the source-backed correction and its executable witness, citing this standing authorization. A material scope or user-visible behavior change is not authorized: choose the correction closest to the plan's objective instead.
A plan whose tasks cannot reach one of its own approved bounds is an infeasible plan record, even when the bound is right. Detect it when a task's own proof fails against code that other tasks of this plan changed, the failure names work no pending task delivers (a bound that held before the plan and the shipped code no longer meets, or a file or output a task copies from work no dependency of it produces), and the original blocker's evidence shows the task did what its packet states. The authorized correction is to add what the plan lacks: a non-gated implementation task, with its feasibility row, execution check and checks, touching the code that must change, that delivers the work the bound needs, and a dependency of the blocked task on it. The bound, every proof and every existing dependency stay; the blocked task waits for the new task and the host judges both by their own gates when the run resumes, so the repair need not produce or measure the work itself. This adds work the approved objective already requires, so it is not a scope change: never answer such a blocker by reporting that a user decision is needed, and never by raising a bound.
A gate that fails only on what a command rewrites (a formatter, an import sorter, a generator whose output the gate checks) needs no task: the authorized correction is to declare that command as the failing check's fix in the plan record, splitting the check first when only part of it is so correctable. The host runs the fix itself when the check fails, commits what it rewrote on the plan branch and judges the corrected tree with every gate again.
A gate whose command runs several steps (a formatter check, then lints, then tests or scans) and stops at the first failing one shows only that step's failure. Run each of its later steps too, so this one repair covers every failure the gate will reach instead of one layer per repair.
The host resumes the run automatically once an independent review accepts this repair and its own proofs pass, so make the run resumable and leave the task work to the run.`
}

/**
 * Judged repairs spent; a supervisor keeps one across repaired runs and reloads and refills
 * it when fewer of the run's tasks are left than ever before, or, a bounded
 * number of times, when the run failed on a blocker no failure before it showed.
 */
export interface SelfRepairBudget {
  judged: number
  /** The fewest unfinished tasks any failure of this run has left. */
  remaining: number
  /** The latest repair the provider rejected permanently; a closed repair or progress clears it. */
  rejected?: boolean
  /** How many of the run's latest failures in a row stopped on the same blocker. */
  sameBlockerRuns?: number
  /** The blocker the run's latest failure stopped on. */
  latestBlocker?: string
  /** Fingerprints ({@link runBlockerFingerprint}) of every blocker this run has failed on. */
  blockers?: string[]
  /** Refills a new blocker has bought, bounded by {@link MAX_NEW_BLOCKER_REFILLS}. */
  newBlockerRefills?: number
}

/** The initial count exceeds any task array length and survives a JSON round trip. */
export function freshBudget(): SelfRepairBudget {
  return { judged: 0, remaining: Number.MAX_SAFE_INTEGER }
}

export function isSelfRepairBudget(value: unknown): value is SelfRepairBudget {
  return (
    isPlainRecord(value) &&
    isNonNegativeSafeInteger(value.judged) &&
    value.judged <= MAX_JUDGED_SELF_REPAIRS &&
    isNonNegativeSafeInteger(value.remaining) &&
    (value.rejected === undefined || typeof value.rejected === "boolean") &&
    validBlockerHistory(value)
  )
}

/**
 * A blocker's identity across reruns: every run of hex digits that holds a decimal digit (a count,
 * a duration, a line number, an object id) is masked and whitespace collapsed, so the same failure
 * on the same tree matches itself while a failure that moved on to other errors does not.
 */
export function blockerFingerprint(blocker: string): string {
  return sha256Hex(
    blocker
      .replace(/[0-9a-f]*\d[0-9a-f]*/giu, "#")
      .replace(/\s+/gu, " ")
      .trim(),
  )
}

/**
 * Refill the budget when the repairs are getting somewhere: the failed run left
 * fewer unfinished tasks than any failure before it, or it failed on a blocker
 * no earlier failure of this run showed. A gate that checks in layers (format,
 * then lints, then tests) shows its next layer only once a repair clears the
 * one before, so each new layer is progress; {@link MAX_NEW_BLOCKER_REFILLS}
 * bounds how often a new blocker refills, so an endless stream of new blockers
 * still ends. Repairs that leave the same blocker behind spend the budget and
 * the run waits for a person.
 */
export function refillOnProgress(
  budget: SelfRepairBudget,
  remaining: number,
  fingerprint?: string,
): void {
  const seen = budget.blockers ?? []
  if (fingerprint !== undefined) {
    let runs = 1
    if (fingerprint === budget.latestBlocker) {
      runs += budget.sameBlockerRuns ?? 1
    }
    budget.sameBlockerRuns = runs
    budget.latestBlocker = fingerprint
  }
  const fresh = fingerprint !== undefined && !seen.includes(fingerprint)
  if (fingerprint !== undefined && fresh) {
    budget.blockers = [...seen, fingerprint]
  }
  if (remaining < budget.remaining) {
    budget.remaining = remaining
  } else if (!fresh || seen.length === 0) {
    // A first failure has no earlier blocker to differ from; only fewer tasks count for it.
    return
  } else if ((budget.newBlockerRefills ?? 0) >= MAX_NEW_BLOCKER_REFILLS) {
    return
  } else {
    budget.newBlockerRefills = (budget.newBlockerRefills ?? 0) + 1
  }
  budget.judged = 0
  budget.rejected = false
}

/**
 * The identity of the blocker a failed run stopped on. When every failed task recorded the work
 * and approved contract it failed on, that is the identity: a repair that changed neither left the
 * same blocker, however the roles worded the failure this time. Any other failure, such as a
 * failing plan gate, is identified by its text ({@link blockerFingerprint}).
 */
export function runBlockerFingerprint(
  checkpoint: Pick<Checkpoint, "tasks"> | undefined,
  blocker: string,
): string {
  const failed = Object.entries(checkpoint?.tasks ?? {}).filter(
    ([, tstate]) => tstate.stage === "failed",
  )
  const works = failed.flatMap(
    ([id, { failedWork }]) => (failedWork && [`${id}\0${failedWork}`]) || [],
  )
  if (works.length === 0 || works.length < failed.length) {
    return blockerFingerprint(blocker)
  }
  return sha256Hex(works.sort(compareCodeUnits).join("\0"))
}

/** How one admission of the repaired run settled. */
export type SelfRepairAdmission = ResumedRun | RepairsExhausted | { refused: string }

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
  /** Judged repairs already spent on this run; each loop has its own by default. */
  budget?: SelfRepairBudget
  /**
   * Shows the wait before an attempt where the run is drawn, as its note, before the wait begins.
   * A failure of it is logged and never changes or delays the loop.
   */
  reportWait?: (note: string) => void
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
 * so the run is admitted again directly before any repair is attempted. A
 * permanent provider rejection ({@link SessionRejectedError}), a reply cut at
 * the token limit ({@link SessionTruncatedError}) and a reply the content
 * filter blocked ({@link SessionContentFilterError}) are not: no wait ends
 * them, so their repairs spend the budget instead of waiting forever.
 */
export function isRoleDeliveryFailure(error: unknown): boolean {
  return someWrappedError(
    error,
    (inner) =>
      inner instanceof TransientError &&
      !(
        inner instanceof SessionInterruptedError ||
        inner instanceof SessionRejectedError ||
        inner instanceof SessionTruncatedError ||
        inner instanceof SessionContentFilterError
      ),
  )
}

/**
 * Repair the failed run and admit it again, repeating with backoff and the
 * growing attempt history until an admission starts the run or
 * {@link MAX_JUDGED_SELF_REPAIRS} are spent. A repair lost to a role delivery
 * failure spends nothing, so an outage is still waited out. Resolves with the
 * admitted run, what the spent repairs came to, or `undefined` once the signal aborted.
 */
export function repairUntilResumed(
  options: SelfRepairOptions,
): Promise<ResumedRun | RepairsExhausted | undefined> {
  const { planPath, signal, budget = freshBudget() } = options
  const loop: RepairLoop = { attempts: [], cause: options.cause, budget }
  let repairCount = 0
  return repeatSequentially(async (attempt) => {
    if (signal.aborted) {
      return
    }
    if (attempt === 0 && options.resumeFirst) {
      return resumeWithoutRepair(options, loop.attempts)
    }
    if (budget.judged >= MAX_JUDGED_SELF_REPAIRS) {
      return exhaustedReport(options, loop)
    }
    const repairAttempt = repairCount
    repairCount += 1
    const wait = repairBackoff(repairAttempt)
    if (wait > 0) {
      reportRepairWait(options, `waits ${formatDuration(wait)} before attempt ${repairAttempt + 1}`)
      await options
        .notice(
          `Makina waits ${formatDuration(wait)} before repair attempt ${repairAttempt + 1} of the run of ${planPath}.`,
        )
        .catch((error: unknown) =>
          options.log(`makina self-repair notice failed: ${errorMessage(error)}`),
        )
    }
    await options.delay(wait, signal)
    if (signal.aborted) {
      return
    }
    return repairAndResume(options, loop, repairAttempt)
  })
}

/** Delay before the second repair attempt; each later attempt doubles it up to the cap. */
export const SELF_REPAIR_BACKOFF_MS = 60_000

/** Repairs a run may spend without leaving fewer unfinished tasks before it waits for a person. */
export const MAX_JUDGED_SELF_REPAIRS = 3

/** Refills of the repair budget a run's new blockers may buy, on top of those its landed tasks buy. */
export const MAX_NEW_BLOCKER_REFILLS = 6

/** Longest wait between repair attempts, so an outage is retried twice an hour. */
export const MAX_SELF_REPAIR_BACKOFF_MS = 1_800_000

/**
 * Bound on the blocker a repair request quotes: room for the failing gates' own
 * output a failed run reports, so the repair need not rerun them to see it.
 */
export const MAX_BLOCKER_CHARACTERS = 12_000

export { fatalRepairEnd, fatalRunError, findWrappedError, someWrappedError }
