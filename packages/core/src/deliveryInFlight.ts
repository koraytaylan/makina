/**
 * One plan in flight: with request delivery, a plan starts or resumes only while no other plan of
 * the repository is in review or running, so each request is built on a base its predecessor's
 * merge already holds.
 */
import { realpath } from "node:fs/promises"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { runLockActivity } from "./checkpointLock.ts"
import { errorMessage, refusalOf, shownCause } from "./errorMessage.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { mapBounded } from "./sequential.ts"
import type { FactoryConfig } from "./types.ts"

/** What a refusal says the rule is. */
const ONE_IN_FLIGHT = "with request delivery one plan is in flight at a time"

/** Limit concurrent filesystem probes across large worktree and checkpoint histories. */
const STATE_READ_WIDTH = 8

/** A start's refusal while another plan holds, or may hold, the place in flight. */
async function inFlightPlanRefusal(
  root: string,
  slug: string,
  other: string,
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
  const checkpoint = await loadCheckpoint(root, other)
  if (checkpoint?.phase === "review" && checkpoint.delivery !== undefined) {
    return refusalOf(
      `${other} is in review at ${checkpoint.delivery.url}; ${ONE_IN_FLIGHT}, so ${slug} starts after that request is merged`,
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
    const refusals = await mapBounded(
      plans.flat(),
      STATE_READ_WIDTH,
      async ({ checkout, candidate }) => {
        const refusal = await inFlightPlanRefusal(checkout, slug, candidate)
        if (refusal === undefined || checkout === current) {
          return refusal
        }
        return `${refusal} (other checkout: ${checkout})`
      },
    )
    return refusals.find((refusal) => refusal !== undefined)
  } catch (error) {
    return `refused: could not tell whether another plan is in flight (${errorMessage(error)}); ${ONE_IN_FLIGHT}, so ${slug} starts once the run states can be read`
  }
}

export { inFlightRefusal }
