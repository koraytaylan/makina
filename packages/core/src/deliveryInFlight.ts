/**
 * One plan in flight: with request delivery, a plan starts or resumes only while no other plan of
 * the repository is in review or running, so each request is built on a base its predecessor's
 * merge already holds.
 */
import { realpath } from "node:fs/promises"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { admissionIsLive, runIsStoppable, selfRepairIsLive } from "./checkpointLock.ts"
import { errorMessage } from "./errorMessage.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { mapBounded } from "./sequential.ts"
import type { FactoryConfig } from "./types.ts"

/** What a refusal says the rule is. */
const ONE_IN_FLIGHT = "with request delivery one plan is in flight at a time"

/** Another plan that holds the place in flight: in review at `url`, repairing, admitting, or running. */
type InFlight =
  | { readonly kind: "review"; readonly slug: string; readonly url: string }
  | { readonly kind: "repairing"; readonly slug: string }
  | { readonly kind: "admitting"; readonly slug: string }
  | { readonly kind: "running"; readonly slug: string }

/** Limit concurrent filesystem probes across large worktree and checkpoint histories. */
const STATE_READ_WIDTH = 8

/** Whether `slug`'s run is in review or live under its run, self-repair, or admission lock. */
async function inFlightOf(root: string, slug: string): Promise<InFlight | undefined> {
  // A run publishes its review before releasing the lock. Read the checkpoint last.
  if (!(await runIsStoppable(root, slug))) {
    const checkpoint = await loadCheckpoint(root, slug)
    if (checkpoint?.phase === "review" && checkpoint.delivery !== undefined) {
      return { kind: "review", slug, url: checkpoint.delivery.url }
    }
    return undefined
  }
  const [repairing, admitting] = await Promise.all([
    selfRepairIsLive(root, slug).catch(() => false),
    admissionIsLive(root, slug).catch(() => false),
  ])
  if (repairing) {
    return { kind: "repairing", slug }
  }
  if (admitting) {
    return { kind: "admitting", slug }
  }
  return { kind: "running", slug }
}

/** The refusal of `slug` while `other` holds the place in flight. */
function inFlightText(slug: string, other: InFlight): string {
  if (other.kind === "review") {
    return `refused: ${other.slug} is in review at ${other.url}; ${ONE_IN_FLIGHT}, so ${slug} starts after that request is merged`
  }
  const activity = new Map<Exclude<InFlight["kind"], "review">, string>([
    ["repairing", "repairing"],
    ["admitting", "starting"],
    ["running", "running"],
  ]).get(other.kind)
  return `refused: ${other.slug} is ${activity}; ${ONE_IN_FLIGHT}, so ${slug} starts after ${other.slug} is delivered and its request is merged`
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
        const holder = await inFlightOf(checkout, candidate)
        if (holder === undefined) {
          return
        }
        const refusal = inFlightText(slug, holder)
        if (checkout === current) {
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
