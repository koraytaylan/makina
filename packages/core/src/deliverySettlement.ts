/**
 * What every settlement of a delivered request shares: the run lock it changes the run under, the
 * checkpoint it re-reads there and a stop's report.
 */
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireLock, LockHeldError } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DeliveryRecord } from "./deliveryRecord.ts"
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

/** The end of every report of a settlement that changed nothing. */
function staysInReview(slug: string): string {
  return `plan ${slug} stays in review`
}

/**
 * The report of a look or settlement that failed before it changed the run: never a run outcome,
 * since the run rests in review and nothing about it needs repair.
 */
function lookFailure(slug: string, delivery: DeliveryRecord, cause: string): string {
  return refusalOf(
    `could not look at ${requestName(delivery)}: ${refusalReason(cause)}; ${staysInReview(slug)}`,
  )
}

/** The report of a stop a person requested while a settlement waited. */
function stoppedSettlement(deps: FactoryDeps, delivery: DeliveryRecord): string {
  return `stopped safely before settling the ${requestName(delivery)}: ${stopCause(deps)}; nothing changed, and ${staysInReview(deps.plan.slug)}`
}

/**
 * Run `work` under the plan's run lock, or answer `held` when another run holds it. The lock is
 * released whatever `work` does.
 * @throws {Error} What `work` throws, and a lock acquisition failure other than a held lock.
 */
async function underPlanLock<T>(
  deps: FactoryDeps,
  held: (error: LockHeldError) => T,
  work: () => Promise<T>,
): Promise<T> {
  const { root, plan, log } = deps
  let release: () => Promise<void>
  try {
    release = await acquireLock(root, plan.slug)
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
 * review with the same request; a stop requested before the lock or found once it is held is
 * honored before `work` starts. The lock is released whatever `work` does.
 * @throws {Error} What `work` throws, and a lock acquisition failure other than a held lock.
 */
function underRunLock(
  settlement: Settlement,
  work: (checkpoint: ReviewCheckpoint) => Promise<string>,
): Promise<string> {
  const { deps, checkpoint } = settlement
  const { root, plan } = deps
  if (deps.signal?.aborted) {
    return Promise.resolve(stoppedSettlement(deps, checkpoint.delivery))
  }
  return underPlanLock(
    deps,
    (error) => refusalOf(`${refusalReason(error.message)}; ${staysInReview(plan.slug)}`),
    async () => {
      const current = await loadCheckpoint(root, plan.slug)
      if (current?.phase !== "review" || current.delivery?.number !== checkpoint.delivery.number) {
        return `nothing to run: plan ${plan.slug} left review while makina looked at its ${requestName(checkpoint.delivery)}`
      }
      if (await runStopRequested(deps)) {
        return stoppedSettlement(deps, checkpoint.delivery)
      }
      return work({ ...current, delivery: current.delivery })
    },
  )
}

export type { ReviewCheckpoint, Settlement }
export {
  lookFailure,
  REQUEST_NOUNS,
  requestName,
  staysInReview,
  stoppedSettlement,
  underPlanLock,
  underRunLock,
}
