/**
 * The work the dashboard lists beside the plans when the settings name a tracker: the open items its
 * source selects, read from the tracker itself, with where makina has taken each one. A recent look is
 * shared for 30 seconds by default (failed looks back off), so the dashboard's
 * poll never becomes a request each time it runs, and one look serves every reader at once. Nothing
 * here throws: a tracker or record that cannot be read is said in `error`, and the plans stay.
 */

import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import {
  MAX_WORK_TITLE_CHARACTERS,
  type TrackerLook,
  type TrackerOptions,
  trackerLook,
} from "./dashboardTracker.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { excerpt, printableText } from "./excerpt.ts"
import { readDashboardIntake } from "./intakeRecord.ts"
import type { IntakeRecord, IntakeState } from "./intakeRecordShape.ts"
import { closeFailureText, completionWarning, intakeRetryTime } from "./intakeText.ts"
import { MAX_NEXT_ITEMS } from "./nowViewBounds.ts"
import { type ResolvedTracker, resolveTracker } from "./services.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"
import {
  SERVICE_LABELS,
  type TrackerDestination,
  type TrackerTarget,
  type WorkItem,
} from "./workSource.ts"

/** Where an item of the tracker stands: not taken yet, or as far as makina has brought it. */
type WorkState = "available" | IntakeState

/** One tracker item as the dashboard shows it. The title is the tracker's text, cut to one printable line. */
interface DashboardWorkItem {
  readonly key: string
  readonly title: string
  readonly url: string
  readonly state: WorkState
  /** Why the item is blocked, deferred or could not be closed. */
  readonly cause?: string
  /** The plans an approved item was read into, as their slugs. */
  readonly plans?: readonly string[]
}

/** The tracker's work as the dashboard lists it. */
interface DashboardWork {
  /** The very tracker that supplied these items, even if settings change before the view draws. */
  readonly destination?: TrackerDestination
  /** The tracker as a person names it: `Jira`, `GitHub`, `GitLab` or `Azure DevOps`. */
  readonly service: string
  /** The work the settings select, in words. */
  readonly selection: string
  /** At most {@link MAX_WORK_ITEMS} items, those that want a person first. */
  readonly items: readonly DashboardWorkItem[]
  /** Up next draws from the full tracker order even when the queue is full of blocked items. */
  readonly available?: { readonly items: readonly DashboardWorkItem[]; readonly more: number }
  /** How many items the list leaves out. */
  readonly more: number
  /** The first tracker page beyond this dashboard's bounded listing. Counts cover known items only. */
  readonly nextPage?: number
  /** Present while the interactive view shows local records and any previous tracker items. */
  readonly refresh?: string
  /** Why the tracker or the records could not be read in full, which never quotes a token. */
  readonly error?: string
  /** Availability is unknown because the intake queue could not be read in full. */
  readonly intakeError?: string
}

/** The most items the dashboard lists; the rest are counted. */
const MAX_WORK_ITEMS = 50

/** The longest an item's cause the dashboard shows. */
const MAX_WORK_CAUSE_CHARACTERS = 200

/** Where each state sorts: what wants a person first, what is finished last. */
const STATE_RANK: Readonly<Record<WorkState, number>> = {
  ready: 0,
  blocked: 1,
  deferred: 1,
  planning: 2,
  approved: 3,
  available: 4,
  done: 5,
  completed: 5,
}

/** The intake records of the source, or why they could not be read. */
async function takenItems(
  root: string,
  target: TrackerTarget,
  { intakeRecords, intakeError, repository }: DashboardWorkOptions,
): Promise<{ records: readonly IntakeRecord[]; error?: string }> {
  if (intakeRecords !== undefined) {
    return {
      records: intakeRecords.filter(
        (record) => record.tracker === target.tracker && record.source === target.source,
      ),
      ...(intakeError !== undefined && { error: intakeError }),
    }
  }
  return await readDashboardIntake(root, target, repository)
}

/** One item of the dashboard from a tracker item and the record of it, when it was taken. */
function listedItem(
  item: Pick<WorkItem, "key" | "title" | "url">,
  record: IntakeRecord | undefined,
): DashboardWorkItem {
  const listed: DashboardWorkItem = {
    key: item.key,
    title: excerpt(printableText(item.title), MAX_WORK_TITLE_CHARACTERS),
    url: item.url,
    state: record?.state ?? "available",
  }
  const retry = record?.partsRetry ?? record?.approvalRetry
  if (retry !== undefined) {
    let { state } = listed
    if (record?.partsRetry) {
      state = "deferred"
    }
    return {
      ...listed,
      state,
      cause: excerpt(
        `${intakeRetryTime(retry)}. ${printableText(retry.cause)}`,
        MAX_WORK_CAUSE_CHARACTERS,
      ),
    }
  }
  if (record?.cause !== undefined && record.state === "blocked") {
    return { ...listed, cause: excerpt(printableText(record.cause), MAX_WORK_CAUSE_CHARACTERS) }
  }
  if (record?.plans !== undefined && record.plans.length > 0) {
    const { closeRetry } = record
    const warning = completionWarning(record.completionDelivery).trim()
    return {
      ...listed,
      plans: record.plans,
      ...(warning && { cause: warning }),
      ...(closeRetry !== undefined && {
        cause: excerpt(closeFailureText(closeRetry), MAX_WORK_CAUSE_CHARACTERS),
      }),
    }
  }
  return listed
}

/**
 * The tracker's items with where each stands, then the items taken that the tracker no longer lists
 * (closed, or no longer selected), sorted so what wants a person comes first. A stable tie keeps
 * available items in intake order, including the order a Jira query requests. An incomplete
 * intake read withholds tracker-only items because their availability cannot be established.
 */
function mergedItems(
  look: TrackerLook,
  records: readonly IntakeRecord[],
  complete: boolean,
): readonly DashboardWorkItem[] {
  const taken = new Map(records.map((record) => [record.key, record]))
  const selected = look.items.filter((item) => complete || taken.has(item.key))
  const listedKeys = new Set(selected.map((item) => item.key))
  const items = [
    ...selected.map((item) => listedItem(item, taken.get(item.key))),
    ...records
      .filter((record) => !listedKeys.has(record.key))
      .map((record) => listedItem(record, record)),
  ]
  return items.toSorted((left, right) => {
    const rank = STATE_RANK[left.state] - STATE_RANK[right.state]
    if (rank !== 0 || left.state === "available") {
      return rank
    }
    return compareCodeUnits(left.key, right.key)
  })
}

/**
 * The work the settings' source selects, listed with where makina has taken each item; undefined when
 * the source is the plan records themselves, which the plans list already is. `freshMs` is how old a
 * look at the tracker the caller still takes (30 seconds by default): a view that stays
 * on screen unattended says a longer time, so it does not ask the tracker twice a minute for hours.
 * Where makina has each item is read fresh on every call, whatever the look's age.
 */
interface DashboardWorkOptions extends TrackerOptions {
  readonly config?: FactoryConfig
  readonly repository?: string
  readonly tracker?: Promise<ResolvedTracker>
  readonly intakeRecords?: readonly IntakeRecord[]
  readonly intakeError?: string
}

async function resolveWorkConfig(
  root: string,
  preloaded: FactoryConfig | undefined,
): Promise<{ readonly config: FactoryConfig } | { readonly broken: DashboardWork }> {
  if (preloaded !== undefined) {
    return { config: preloaded }
  }
  try {
    return { config: await loadFactoryConfig(root, { apply: false }) }
  } catch (error) {
    return {
      broken: {
        service: "Work source",
        selection: "",
        items: [],
        more: 0,
        error: refusalReason(errorMessage(error)),
      },
    }
  }
}

async function loadDashboardWork(
  root: string,
  options: DashboardWorkOptions = {},
): Promise<DashboardWork | undefined> {
  const resolved = await resolveWorkConfig(root, options.config)
  if ("broken" in resolved) {
    return resolved.broken
  }
  const { config } = resolved
  const { source } = config
  if (source === undefined) {
    return undefined
  }
  const service = SERVICE_LABELS[source.kind]
  const selection = sourceSelection(config)
  let tracker: ResolvedTracker
  try {
    tracker = await (options.tracker ?? resolveTracker({ root, config }, source))
  } catch (error) {
    return { service, selection, items: [], more: 0, error: refusalReason(errorMessage(error)) }
  }
  const [look, taken] = await Promise.all([
    trackerLook({ root, config }, tracker, options),
    takenItems(root, tracker.target, options),
  ])
  const merged = mergedItems(look, taken.records, taken.error === undefined)
  const available = merged.filter((item) => item.state === "available")
  const errors = [look.error, taken.error].filter((error) => error !== undefined)
  return {
    destination: tracker.target,
    service,
    selection,
    ...(look.refreshing && { refresh: `Refreshing ${service}.` }),
    ...(taken.error === undefined &&
      merged.length > MAX_WORK_ITEMS && {
        available: {
          items: available.slice(0, MAX_NEXT_ITEMS),
          more: Math.max(0, available.length - MAX_NEXT_ITEMS),
        },
      }),
    items: merged.slice(0, MAX_WORK_ITEMS),
    more: Math.max(0, merged.length - MAX_WORK_ITEMS),
    ...(look.nextPage !== undefined && { nextPage: look.nextPage }),
    ...(errors.length > 0 && { error: errors.join("; ") }),
    ...(taken.error !== undefined && { intakeError: taken.error }),
  }
}

export type { DashboardWork, DashboardWorkItem, WorkState }
export { loadDashboardWork, MAX_WORK_ITEMS }
