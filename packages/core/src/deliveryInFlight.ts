/**
 * One plan in flight: with request delivery, a plan starts or resumes only while no other plan of
 * the repository is in review or running, so each request is built on a base its predecessor's
 * merge already holds.
 */
import { readdir } from "node:fs/promises"
import { factoryDir, loadCheckpoint } from "./checkpoint.ts"
import { runLockIsLive } from "./checkpointLock.ts"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import type { FactoryConfig } from "./types.ts"

/** What a refusal says the rule is. */
const ONE_IN_FLIGHT = "with request delivery one plan is in flight at a time"

/** Another plan that holds the place in flight: in review at `url`, or running. */
type InFlight =
  | { readonly kind: "review"; readonly slug: string; readonly url: string }
  | { readonly kind: "running"; readonly slug: string }

/** The run state directories of the repository's plans other than `slug`. */
async function otherRunSlugs(root: string, slug: string): Promise<string[]> {
  const entries = await unlessMissing(readdir(factoryDir(root), { withFileTypes: true }), [])
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== slug)
    .map((entry) => entry.name)
}

/** Whether `slug`'s run is in review or live under its run lock. */
async function inFlightOf(root: string, slug: string): Promise<InFlight | undefined> {
  const checkpoint = await loadCheckpoint(root, slug)
  if (checkpoint?.phase === "review" && checkpoint.delivery !== undefined) {
    return { kind: "review", slug, url: checkpoint.delivery.url }
  }
  if (await runLockIsLive(root, slug)) {
    return { kind: "running", slug }
  }
  return undefined
}

/** The refusal of `slug` while `other` holds the place in flight. */
function inFlightText(slug: string, other: InFlight): string {
  if (other.kind === "review") {
    return `refused: ${other.slug} is in review at ${other.url}; ${ONE_IN_FLIGHT}, so ${slug} starts after that request is merged`
  }
  return `refused: ${other.slug} is running; ${ONE_IN_FLIGHT}, so ${slug} starts after ${other.slug} is delivered and its request is merged`
}

/**
 * The refusal of starting or resuming `slug` while another plan of the repository at `root` is in
 * review or live under its run lock, or undefined when none is or the settings deliver locally.
 * The plan's own state never refuses it. A state that cannot be read refuses, naming why, since a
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
    const slugs = await otherRunSlugs(root, slug)
    const states = await Promise.all(slugs.map((candidate) => inFlightOf(root, candidate)))
    const holder = states.find((state) => state !== undefined)
    if (holder === undefined) {
      return undefined
    }
    return inFlightText(slug, holder)
  } catch (error) {
    return `refused: could not tell whether another plan is in flight (${errorMessage(error)}); ${ONE_IN_FLIGHT}, so ${slug} starts once the run states can be read`
  }
}

export { inFlightRefusal }
