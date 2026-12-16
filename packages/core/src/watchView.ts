/**
 * The watch of a repository as a view reads it, from disk, so a view in another process than the
 * watch's sees the same: whether it is on, which item it is scoped to, since when, what it does now,
 * the last thing it did and when it looks next. It never throws, and says in words a person reads:
 * its steps may name a tracker item by its title, so none of it is for a model.
 */
import { errorMessage } from "./errorMessage.ts"
import {
  isLegacyScopedWatch,
  liveModeAttempts,
  readWatchRecord,
  registeredWatchOf,
} from "./modeControl.ts"
import { repositoryIdentity } from "./stateHome.ts"
import { readWatchActivity } from "./watchActivityRecord.ts"

/**
 * Where the watch stands. `on` has `now`, `last` and `nextLookAt` when the watch's own record of
 * them is sound. `resumes`: no process runs it, and the next plugin load in its conversation does.
 * `unverified`: its lock cannot be judged, so it may be running. `unreadable`: its record cannot be
 * read.
 */
type WatchView =
  | { readonly kind: "off" }
  | {
      readonly kind: "resumes"
      readonly item?: string
      readonly since: number
      readonly attempted?: readonly string[]
    }
  | { readonly kind: "unverified"; readonly cause: string }
  | { readonly kind: "unreadable"; readonly cause: string }
  | {
      readonly kind: "on"
      readonly attempted?: readonly string[]
      readonly item?: string
      readonly since?: number
      readonly now?: string
      readonly last?: string
      readonly nextLookAt?: number
    }

/** The watch of `root`'s repository as a view reads it. */
async function watchView(root: string, repository?: string | Promise<string>): Promise<WatchView> {
  try {
    const resolved = await (repository ?? repositoryIdentity(root))
    const registered = await registeredWatchOf(root, resolved)
    if (registered?.lockError !== undefined) {
      return { kind: "unverified", cause: registered.lockError }
    }
    const record = await readWatchRecord(root, resolved)
    const scoped = {
      ...(record?.item !== undefined && { item: record.item }),
      ...(record?.history !== undefined && { attempted: Object.keys(record.history) }),
    }
    if (registered === undefined) {
      if (record === undefined || isLegacyScopedWatch(record)) {
        return { kind: "off" }
      }
      return { kind: "resumes", ...scoped, since: record.startedAt }
    }
    const activity = await readWatchActivity(root, record?.startedAt, resolved)
    return {
      kind: "on",
      ...scoped,
      ...(record !== undefined && { since: record.startedAt }),
      ...(activity !== undefined && {
        now: activity.now,
        ...(activity.last !== undefined && { last: activity.last }),
        ...(activity.nextLookAt !== undefined && { nextLookAt: activity.nextLookAt }),
      }),
    }
  } catch (error) {
    return { kind: "unreadable", cause: errorMessage(error) }
  }
}

/** A live auto mode takes precedence over a watch awaiting reload. */
async function viewAttempts(
  repositoryOf: () => Promise<string>,
  auto: boolean,
  watch: WatchView,
): Promise<ReadonlySet<string> | undefined> {
  if (auto) {
    return liveModeAttempts("auto", await repositoryOf())
  }
  if (watch.kind === "on") {
    return (await liveModeAttempts("watch", await repositoryOf())) ?? new Set(watch.attempted)
  }
  if (watch.kind === "resumes") {
    return new Set(watch.attempted)
  }
  return undefined
}

export type { WatchView }
export { viewAttempts, watchView }
