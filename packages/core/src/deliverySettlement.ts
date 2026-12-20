/**
 * What every settlement of a delivered request shares: the run lock it changes the run under, the
 * checkpoint it re-reads there and a stop's report.
 */
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireLock, LockHeldError } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { type DeliveryRecord, sameRequest } from "./deliveryRecord.ts"
import { errorMessage, refusalOf, refusalReason } from "./errorMessage.ts"
import { runStopRequested, stopCause } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { ChangeRequest } from "./forge.ts"
import type { DeliveryService } from "./services.ts"
import type { ForgeKind } from "./types.ts"

/** A checkpoint in review, which always holds the request it was delivered as. */
type ReviewCheckpoint = Checkpoint & { delivery: DeliveryRecord }

/** What each forge calls a request, for a report written before its forge could be built. */
const REQUEST_NOUNS: Readonly<Record<ForgeKind, string>> = {
  github: "pull request",
  gitlab: "merge request",
  azure: "pull request",
}

/** One settlement of a request the look found merged or closed. */
interface Settlement {
  readonly deps: FactoryDeps
  /** The checkpoint as it was read before the look. */
  readonly checkpoint: ReviewCheckpoint
  readonly service: DeliveryService
  readonly request: ChangeRequest
}

/** The request a review checkpoint names, as a report names it: `pull request <url>`. */
function requestName(delivery: DeliveryRecord): string {
  return `${REQUEST_NOUNS[delivery.forge]} ${delivery.url}`
}

/**
 * What a run stopped on a request closed without a merge says, wherever the close is first seen: a
 * look at the request, a start of its stopped run or the delivery that would have replaced it. The
 * stop's cause, and what the stop keeps.
 */
function closedRequestStop(delivery: DeliveryRecord): { cause: string; kept: string } {
  return {
    cause: `the ${requestName(delivery)} was closed without being merged`,
    kept: `the plan is not landed and its delivery record is kept; running it again delivers it as a new ${REQUEST_NOUNS[delivery.forge]}`,
  }
}

/**
 * Whether `delivery` says its request's close was seen and keeps no feedback round: the record of a
 * run a resume delivers as a second request, which only a person who names the plan asks for. A
 * run that keeps a round is resumed by anyone, since its resume answers the request it has.
 */
function closeSeen(delivery: DeliveryRecord | undefined): delivery is DeliveryRecord {
  return delivery !== undefined && delivery.round === undefined && delivery.closed === true
}

/**
 * Whether `delivery` stopped inside a feedback round and needs a person rather than a mode,
 * whether the round stopped before committing (`round` absent) or after committing (`round` kept).
 */
function feedbackLeft(delivery: DeliveryRecord | undefined): delivery is DeliveryRecord {
  return delivery !== undefined && delivery.feedbackStopped === true
}

/**
 * Why a mode leaves the plan `slug`, whose record says a feedback round stopped on it
 * ({@link feedbackLeft}), to a person.
 */
function feedbackLeftForPerson(slug: string, delivery: DeliveryRecord): string {
  return `${slug} is left for you: a feedback round on its ${requestName(delivery)} stopped and needs your decision; /${IMPLEMENT_COMMAND_NAME} ${slug} looks again and resumes it`
}

/**
 * Why a mode leaves the plan `slug`, whose record says its request's close was seen
 * ({@link closeSeen}), to a person. It says what is recorded, which was true when makina looked,
 * and what the person's own start does: that start looks again, so the words also hold for a
 * request reopened or merged since.
 */
function leftForPerson(slug: string, delivery: DeliveryRecord): string {
  return `${slug} is left for you: its ${requestName(delivery)} was closed without being merged when makina last looked, and /${IMPLEMENT_COMMAND_NAME} ${slug} looks again and, if it is still closed, delivers the plan as a new ${REQUEST_NOUNS[delivery.forge]}`
}

/** The end of every report of a settlement that changed nothing. */
function staysInReview(slug: string): string {
  return `plan ${slug} stays in review`
}

function unchangedPhase(slug: string, phase: Checkpoint["phase"]): string {
  if (phase === "stopped") {
    return `plan ${slug} stays stopped`
  }
  return staysInReview(slug)
}

function lookFailure(checkpoint: ReviewCheckpoint, cause: string): string {
  const { slug, delivery, phase } = checkpoint
  return refusalOf(
    `could not look at ${requestName(delivery)}: ${refusalReason(cause)}; ${unchangedPhase(slug, phase)}`,
  )
}

/** The report of a stop a person requested while a settlement waited. */
function stoppedSettlement(
  deps: FactoryDeps,
  delivery: DeliveryRecord,
  phase: Checkpoint["phase"] = "review",
): string {
  return `stopped safely before settling the ${requestName(delivery)}: ${stopCause(deps)}; nothing changed, and ${unchangedPhase(deps.plan.slug, phase)}`
}

/**
 * Run `work` under the plan's run lock, or answer `held` when another run holds it. The lock is
 * taken as a run's start takes it: a stop marker left by work that ended, such as a stopped
 * feedback round whose run rests in review, is cleared, because no later start would clear it for
 * a request that merged, and a stop requested once the lock exists survives. The lock is
 * released whatever `work` does.
 * @throws {Error} What `work` throws, and a lock acquisition failure other than a held lock.
 */
async function underPlanLock<T>(
  deps: FactoryDeps,
  held: (error: LockHeldError) => T,
  work: () => Promise<T>,
  options: { readonly clearsLeftoverStop?: boolean } = {},
): Promise<T> {
  const { root, plan, log } = deps
  let release: () => Promise<void>
  try {
    release = await acquireLock(root, plan.slug, {
      clearsLeftoverStop: options.clearsLeftoverStop ?? true,
    })
  } catch (error) {
    if (error instanceof LockHeldError) {
      return held(error)
    }
    throw error
  }
  try {
    return await work()
  } finally {
    await release().catch((error: unknown) =>
      log(`run lock release after settling ${plan.slug}'s request failed: ${errorMessage(error)}`),
    )
  }
}

/**
 * Run `work` under the plan's run lock on the checkpoint read again there, which must still be in
 * review with the same request and checkout ownership, or stopped with the exact gated answer a person chose to settle.
 * A stop requested before the lock or found once it is held is
 * honored before `work` starts. The lock is released whatever `work` does.
 * @throws {Error} What `work` throws, and a lock acquisition failure other than a held lock.
 */
function underRunLock(
  settlement: Settlement,
  work: (checkpoint: ReviewCheckpoint) => Promise<string>,
  phase: "review" | "stopped" = "review",
): Promise<string> {
  const { deps, checkpoint } = settlement
  const { root, plan } = deps
  if (deps.signal?.aborted) {
    return Promise.resolve(stoppedSettlement(deps, checkpoint.delivery, phase))
  }
  return underPlanLock(
    deps,
    (error) => refusalOf(`${refusalReason(error.message)}; ${unchangedPhase(plan.slug, phase)}`),
    async () => {
      const current = await loadCheckpoint(root, plan.slug)
      if (
        current?.phase !== phase ||
        !sameRequest(current.delivery, checkpoint.delivery) ||
        (phase === "stopped" &&
          (current.planBranch !== checkpoint.planBranch ||
            JSON.stringify(current.delivery) !== JSON.stringify(checkpoint.delivery)))
      ) {
        if (phase === "review") {
          return `nothing to run: plan ${plan.slug} left review while makina looked at its ${requestName(checkpoint.delivery)}`
        }
        return refusalOf(
          `the saved feedback on plan ${plan.slug} changed during the request check. Check the saved answer and start again`,
        )
      }
      if (
        current.baseBranch !== checkpoint.baseBranch ||
        current.planDir !== checkpoint.planDir ||
        current.integrationWorktree !== checkpoint.integrationWorktree ||
        current.planBranch !== checkpoint.planBranch
      ) {
        return refusalOf(
          `checkout ownership changed for plan ${plan.slug} during the request check. Check its saved branch and worktree before trying again`,
        )
      }
      if (await runStopRequested(deps)) {
        return stoppedSettlement(deps, checkpoint.delivery, phase)
      }
      return work({ ...current, delivery: current.delivery })
    },
  )
}

export type { ReviewCheckpoint, Settlement }
export {
  closedRequestStop,
  closeSeen,
  feedbackLeft,
  feedbackLeftForPerson,
  leftForPerson,
  lookFailure,
  REQUEST_NOUNS,
  requestName,
  staysInReview,
  stoppedSettlement,
  unchangedPhase,
  underPlanLock,
  underRunLock,
}
