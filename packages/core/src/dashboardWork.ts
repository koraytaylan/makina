/**
 * The work the dashboard lists beside the plans when the settings name a tracker: the open items its
 * source selects, read from the tracker itself, with where makina has taken each one. A tracker is
 * asked at most once in {@link WORK_FRESH_MS} (a failed look is asked again sooner), so the dashboard's
 * poll never becomes a request each time it runs, and one look serves every reader at once. Nothing
 * here throws: a tracker or record that cannot be read is said in `error`, and the plans stay.
 */

import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { excerpt, printableText } from "./excerpt.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { listIntakeRecords } from "./intakeRecord.ts"
import type { IntakeRecord, IntakeState } from "./intakeRecordShape.ts"
import { type ServiceInputs, workSourceOf } from "./services.ts"
import { sha256Hex } from "./sha256.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"
import type { WorkItem } from "./workSource.ts"

/** Where an item of the tracker stands: not taken yet, or as far as makina has brought it. */
type WorkState = "available" | IntakeState

/** One tracker item as the dashboard shows it. The title is the tracker's text, cut to one printable line. */
interface DashboardWorkItem {
  readonly key: string
  readonly title: string
  readonly url: string
  readonly state: WorkState
  /** Why a blocked item is blocked. */
  readonly cause?: string
  /** The plans an approved item was read into, as their slugs. */
  readonly plans?: readonly string[]
}

/** The tracker's work as the dashboard lists it. */
interface DashboardWork {
  /** The tracker as a person names it: `Jira`, `GitHub`, `GitLab` or `Azure DevOps`. */
  readonly service: string
  /** The work the settings select, in words. */
  readonly selection: string
  /** At most {@link MAX_WORK_ITEMS} items, those that want a person first. */
  readonly items: readonly DashboardWorkItem[]
  /** How many items the list leaves out. */
  readonly more: number
  /** Why the tracker or the records could not be read in full, which never quotes a token. */
  readonly error?: string
}

/** The most items the dashboard lists; the rest are counted. */
const MAX_WORK_ITEMS = 50

/** The longest title the dashboard shows. */
const MAX_WORK_TITLE_CHARACTERS = 120

/** How long a look at the tracker is reused. */
const WORK_FRESH_MS = 30_000

/** Initial backoff after a failed look at the tracker, doubling up to {@link MAX_WORK_FAILED_FRESH_MS}. */
const WORK_FAILED_FRESH_MS = 60_000
const MAX_WORK_FAILED_FRESH_MS = 600_000
const BACKOFF_MULTIPLIER = 2

/** The longest an item's blocked cause the dashboard shows. */
const MAX_WORK_CAUSE_CHARACTERS = 200

/** Where each state sorts: what wants a person first, what is finished last. */
const STATE_RANK: Readonly<Record<WorkState, number>> = {
  ready: 0,
  blocked: 1,
  planning: 2,
  approved: 3,
  available: 4,
  done: 5,
}

/** What one look at the tracker found: its open items, or why it could not be read. */
interface TrackerLook {
  readonly items: readonly WorkItem[]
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

/** What a look is keyed by: the repository and every setting that says which tracker is asked and how, none of which holds a token. */
function lookKey(root: string, config: FactoryConfig): string {
  const { source, github, gitlab, azure, jira, delivery } = config
  return sha256Hex(JSON.stringify([root, source, github, gitlab, azure, jira, delivery?.remote]))
}

/** The tracker's open items, or the reason it could not be read. */
async function lookAtTracker(inputs: ServiceInputs): Promise<TrackerLook> {
  try {
    const source = await workSourceOf(inputs)
    return {
      items:
        (await source?.items(AbortSignal.timeout(WORK_LOOK_TIMEOUT_MS), { includeParts: false })) ??
        [],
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
  nowOption: number | undefined,
  freshMs: number,
): Promise<TrackerLook> {
  let clock = Date.now
  if (nowOption !== undefined) {
    clock = () => nowOption
  }
  const now = clock()
  const { finished, running } = looks()
  const key = lookKey(inputs.root, inputs.config)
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
  const pending = running.get(key)
  if (pending !== undefined) {
    return pending
  }
  const started = lookAtTracker(inputs).then((look) => {
    let failures = 0
    if (look.error !== undefined) {
      failures = (finished.get(key)?.failures ?? 0) + 1
    }
    finished.set(key, { at: clock(), failures, look })
    running.delete(key)
    return look
  })
  running.set(key, started)
  return started
}

/** The intake records of the source, or why they could not be read. */
async function takenItems(
  root: string,
  config: FactoryConfig,
  intakeRecords?: readonly IntakeRecord[],
  repository?: string,
): Promise<{ records: readonly IntakeRecord[]; error?: string }> {
  if (intakeRecords !== undefined) {
    return { records: intakeRecords }
  }
  const kind = config.source?.kind
  if (kind === undefined) {
    return { records: [] }
  }
  try {
    return { records: await listIntakeRecords(root, kind, repository) }
  } catch (error) {
    return { records: [], error: refusalReason(errorMessage(error)) }
  }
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
  if (record?.cause !== undefined && record.state === "blocked") {
    return { ...listed, cause: excerpt(printableText(record.cause), MAX_WORK_CAUSE_CHARACTERS) }
  }
  if (record?.plans !== undefined && record.plans.length > 0) {
    return { ...listed, plans: record.plans }
  }
  return listed
}

/**
 * The tracker's items with where each stands, then the items taken that the tracker no longer lists
 * (closed, or no longer selected), sorted so what wants a person comes first.
 */
function mergedItems(
  look: TrackerLook,
  records: readonly IntakeRecord[],
): readonly DashboardWorkItem[] {
  const taken = new Map(records.map((record) => [record.key, record]))
  const listedKeys = new Set(look.items.map((item) => item.key))
  const items = [
    ...look.items.map((item) => listedItem(item, taken.get(item.key))),
    ...records
      .filter((record) => !listedKeys.has(record.key))
      .map((record) => listedItem(record, record)),
  ]
  return items.toSorted(
    (left, right) =>
      STATE_RANK[left.state] - STATE_RANK[right.state] || compareCodeUnits(left.key, right.key),
  )
}

/** The words that name a service the settings read, by the kind of source. */
const SERVICE_LABELS = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
  jira: "Jira",
} as const

/**
 * The work the settings' source selects, listed with where makina has taken each item; undefined when
 * the source is the plan records themselves, which the plans list already is. `freshMs` is how old a
 * look at the tracker the caller still takes ({@link WORK_FRESH_MS} unless it says): a view that stays
 * on screen unattended says a longer time, so it does not ask the tracker twice a minute for hours.
 * Where makina has each item is read fresh on every call, whatever the look's age.
 */
interface DashboardWorkOptions {
  readonly now?: number
  readonly freshMs?: number
  readonly config?: FactoryConfig
  readonly repository?: string
  readonly intakeRecords?: readonly IntakeRecord[]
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
  const [look, taken] = await Promise.all([
    trackerLook({ root, config }, options.now, options.freshMs ?? WORK_FRESH_MS),
    takenItems(root, config, options.intakeRecords, options.repository),
  ])
  const merged = mergedItems(look, taken.records)
  const errors = [look.error, taken.error].filter((error) => error !== undefined)
  return {
    service: SERVICE_LABELS[source.kind],
    selection: sourceSelection(config),
    items: merged.slice(0, MAX_WORK_ITEMS),
    more: Math.max(0, merged.length - MAX_WORK_ITEMS),
    ...(errors.length > 0 && { error: errors.join("; ") }),
  }
}

export type { DashboardWork, DashboardWorkItem, WorkState }
export {
  loadDashboardWork,
  MAX_WORK_FAILED_FRESH_MS,
  MAX_WORK_ITEMS,
  WORK_FAILED_FRESH_MS,
  WORK_FRESH_MS,
}
