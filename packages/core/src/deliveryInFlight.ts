/**
 * One plan in flight: with request delivery, a plan starts or resumes only while no other plan of
 * the repository is in review or running, so each request is built on a base its predecessor's
 * merge already holds.
 */
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, factoryStateSlugs, loadCheckpoint, slugDir } from "./checkpoint.ts"
import { runLockActivity } from "./checkpointLock.ts"
import { cacheableSignature } from "./dashboardFiles.ts"
import { errorMessage, refusalOf, shownCause } from "./errorMessage.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { type BoundedCacheScan, boundedCacheScan } from "./hostRegistry.ts"
import { mapBounded } from "./sequential.ts"
import type { FactoryConfig } from "./types.ts"

/** What a refusal says the rule is. */
const ONE_IN_FLIGHT = "with request delivery one plan is in flight at a time"

/** Limit concurrent filesystem probes across large worktree and checkpoint histories. */
const STATE_READ_WIDTH = 8
const MAX_REVIEW_STATES = 4096

/** Admission needs only the review URL. Never retain mutable dashboard checkpoints or lock decisions. */
interface ReviewState {
  readonly signature: string
  readonly url: string | undefined
}

async function reviewUrl(
  root: string,
  slug: string,
  scan: BoundedCacheScan<ReviewState>,
): Promise<string | undefined> {
  const path = join(slugDir(root, slug), CHECKPOINT_FILE)
  const signature = await cacheableSignature(path)
  const cached = scan.get(path)
  if (cached !== undefined && cached.signature === signature) {
    scan.keep(path, cached)
    return cached.url
  }
  const checkpoint = await loadCheckpoint(root, slug)
  if (checkpoint === undefined) {
    return undefined
  }
  let url: string | undefined
  if (checkpoint.phase === "review") {
    url = checkpoint.delivery?.url
  }
  if (signature !== undefined && signature === (await cacheableSignature(path))) {
    scan.keep(path, { signature, url })
  }
  return url
}

/** A start's refusal while another plan holds, or may hold, the place in flight. */
async function inFlightPlanRefusal(
  root: string,
  slug: string,
  other: string,
  scan: BoundedCacheScan<ReviewState>,
): Promise<string | undefined> {
  let activity: Awaited<ReturnType<typeof runLockActivity>>
  try {
    activity = await runLockActivity(root, other)
  } catch (error) {
    return refusalOf(
      `${other}'s locks could not be verified (${shownCause(error)}); ${ONE_IN_FLIGHT}, so ${slug} starts once the run states can be read`,
    )
  }
  if (activity !== undefined) {
    return refusalOf(
      `${other} is ${activity}; ${ONE_IN_FLIGHT}, so ${slug} starts after ${other} is delivered and its request is merged`,
    )
  }
  // A run publishes its review before releasing the lock. Read the checkpoint last.
  const url = await reviewUrl(root, other, scan)
  if (url !== undefined) {
    return refusalOf(
      `${other} is in review at ${url}; ${ONE_IN_FLIGHT}, so ${slug} starts after that request is merged`,
    )
  }
}

/**
 * The refusal of starting or resuming `slug` while another plan of the repository at `root` is in
 * review or live under its run lock, or undefined when none is or the settings deliver locally.
 * Only the same slug in the current checkout is exempt. A state that cannot be read refuses, naming why, since a
 * plan in flight might hide behind it.
 */
async function inFlightRefusal(
  root: string,
  slug: string,
  config: FactoryConfig,
): Promise<string | undefined> {
  if (config.delivery === undefined) {
    return undefined
  }
  try {
    const [current, listing] = await Promise.all([realpath(root), listWorktrees(root)])
    const roots = new Set([current, ...parseWorktreeListing(listing).map(({ path }) => path)])
    const plans = await mapBounded([...roots], STATE_READ_WIDTH, async (checkout) => {
      const slugs = await factoryStateSlugs(checkout)
      return slugs
        .filter((candidate) => checkout !== current || candidate !== slug)
        .map((candidate) => ({ checkout, candidate }))
    })
    const scan = boundedCacheScan<ReviewState>("delivery.reviewStates", MAX_REVIEW_STATES)
    const refusals = await mapBounded(
      plans.flat(),
      STATE_READ_WIDTH,
      async ({ checkout, candidate }) => {
        const refusal = await inFlightPlanRefusal(checkout, slug, candidate, scan)
        if (refusal === undefined || checkout === current) {
          return refusal
        }
        return `${refusal} (other checkout: ${checkout})`
      },
    )
    scan.publish()
    return refusals.find((refusal) => refusal !== undefined)
  } catch (error) {
    return `refused: could not tell whether another plan is in flight (${errorMessage(error)}); ${ONE_IN_FLIGHT}, so ${slug} starts once the run states can be read`
  }
}

export { inFlightRefusal }
