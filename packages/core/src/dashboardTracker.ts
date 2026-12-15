/** Share one tracker request across dashboards. Interactive views can subscribe and keep drawing local work while it runs. */
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalFailure } from "./journal.ts"
import type { ResolvedTracker, ServiceInputs } from "./services.ts"
import { sha256Hex } from "./sha256.ts"
import type { FactoryConfig } from "./types.ts"
import type { WorkItem } from "./workSource.ts"

/** How long a look at the tracker is reused. */
const WORK_FRESH_MS = 30_000

/** Initial backoff after a failed look at the tracker, doubling up to {@link MAX_WORK_FAILED_FRESH_MS}. */
const WORK_FAILED_FRESH_MS = 60_000
const MAX_WORK_FAILED_FRESH_MS = 600_000
const BACKOFF_MULTIPLIER = 2

interface TrackerOptions {
  readonly now?: number
  readonly freshMs?: number
  /** Return immediately with cached tracker items. Subscribe with onTrackerRefresh for the result. */
  readonly background?: boolean
}

/** What one look at the tracker found: its open items, or why it could not be read. */
interface TrackerLook {
  readonly items: readonly WorkItem[]
  readonly refreshing?: true
  readonly error?: string
}

/** What the looks of this process hold: each finished look and when it settled, and each look still being made. */
interface WorkLooks {
  readonly finished: Map<
    string,
    { readonly at: number; readonly failures: number; readonly look: TrackerLook }
  >
  readonly running: Map<string, Promise<TrackerLook>>
}

/** The longest one look at a tracker may take, whoever asked for it. */
const WORK_LOOK_TIMEOUT_MS = 30_000

/** The looks made in this process, shared by every dashboard that asks. */
function looks(): WorkLooks {
  return reloadSafeRegistry("dashboard-work-looks", () => ({
    finished: new Map(),
    running: new Map(),
  }))
}

function refreshListeners(): Set<(root: string) => void> {
  return reloadSafeRegistry("dashboard-work-refresh", () => new Set<(root: string) => void>())
}

/** Subscribe until disposal so even an idle view redraws as soon as the tracker answers. */
function onTrackerRefresh(listener: (root: string) => void): () => void {
  const listeners = refreshListeners()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notifyRefresh(root: string): void {
  for (const listener of [...refreshListeners()]) {
    try {
      listener(root)
    } catch (error) {
      journalFailure("tracker refresh listener", error)
    }
  }
}

/** What a look is keyed by: the repository and every setting that says which tracker is asked and how, none of which holds a token. */
function lookKey(root: string, config: FactoryConfig, tracker: string): string {
  const { source, github, gitlab, azure, jira, delivery } = config
  return sha256Hex(
    JSON.stringify([root, tracker, source, github, gitlab, azure, jira, delivery?.remote]),
  )
}

/** The tracker's open items, or the reason it could not be read. */
async function lookAtTracker(tracker: ResolvedTracker): Promise<TrackerLook> {
  try {
    const source = await tracker.connect()
    return {
      items: await source.items(AbortSignal.timeout(WORK_LOOK_TIMEOUT_MS), { includeParts: false }),
    }
  } catch (error) {
    return { items: [], error: refusalReason(errorMessage(error)) }
  }
}

/**
 * The tracker's look: a recent one reused, and one being made shared, so one look serves every reader.
 * `freshMs` is how old a look this reader still takes; a failed one backs off exponentially without
 * polling faster than `freshMs`.
 */
function trackerLook(
  inputs: ServiceInputs,
  tracker: ResolvedTracker,
  { now: nowOption, freshMs = WORK_FRESH_MS, background }: TrackerOptions,
): Promise<TrackerLook> {
  let clock = Date.now
  if (nowOption !== undefined) {
    clock = () => nowOption
  }
  const now = clock()
  const { finished, running } = looks()
  const key = lookKey(inputs.root, inputs.config, tracker.target.tracker)
  const known = finished.get(key)
  if (known !== undefined) {
    let fresh = freshMs
    if (known.look.error !== undefined) {
      const backoff = Math.min(
        WORK_FAILED_FRESH_MS * BACKOFF_MULTIPLIER ** Math.max(0, known.failures - 1),
        MAX_WORK_FAILED_FRESH_MS,
      )
      fresh = Math.max(freshMs, backoff)
    }
    if (now - known.at < fresh) {
      return Promise.resolve(known.look)
    }
  }
  let pending = running.get(key)
  if (pending === undefined) {
    pending = lookAtTracker(tracker).then((look) => {
      let failures = 0
      if (look.error !== undefined) {
        failures = (known?.failures ?? 0) + 1
      }
      finished.set(key, { at: clock(), failures, look })
      running.delete(key)
      notifyRefresh(inputs.root)
      return look
    })
    running.set(key, pending)
  }
  if (background) {
    return Promise.resolve({ items: known?.look.items ?? [], refreshing: true })
  }
  return pending
}

export type { TrackerLook, TrackerOptions }
export {
  MAX_WORK_FAILED_FRESH_MS,
  onTrackerRefresh,
  trackerLook,
  WORK_FAILED_FRESH_MS,
  WORK_FRESH_MS,
}
