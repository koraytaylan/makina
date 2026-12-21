/**
 * The dashboard pane's plan rows on the wire: the index the pane model carries, one row per plan and
 * the page of rows the mod reads at a time, with the request that names a page. Like the pane model it only encodes, parses and bounds,
 * so the mod can load it inside Claude's loader. No row count is capped here: one reply bounds a page.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"
import {
  hasOnlyKeys,
  isOptionalField,
  isOptionalText,
  isPaneDigest,
  isPaneText,
  PANE_REASON_CHARACTERS,
} from "./paneFields.ts"
import { isCount, listOf, optional, parseShape, recordOf, required } from "./paneShape.ts"

/** The argument the mod sends its internal request command to get one page of the plan rows. */
const PANE_PLANS_REQUEST_ARGUMENT = "--pane-plans"

/** A larger set of live runs travels on the ordinary pages. */
const MAX_LIVE_PLAN_METRICS = 64

/** A page's first row as a request spells it: a plain whole number. */
const PANE_START_PATTERN = /^(?:0|[1-9]\d*)$/u

/** What a plan row shows its plan's state as, by its mark and color. */
const PANE_PLAN_STATES = [
  "running",
  "stopping",
  "done",
  "failed",
  "stopped",
  "review",
  "waiting",
  "pending",
  "unknown",
] as const
type PanePlanState = (typeof PANE_PLAN_STATES)[number]

/**
 * What a plan row's button does: /makina-implement for a start or resume, /makina-stop-plan for a
 * stop, and for a plan its dependencies keep from starting, show why.
 */
const PANE_PLAN_ACTIONS = ["start", "resume", "stop", "blocked"] as const
type PanePlanAction = (typeof PANE_PLAN_ACTIONS)[number]

/**
 * One plan of the checkout. `title` is present only when it says more than the slug; `elapsed` and
 * `tokens` are already formatted by the engine, `note` names why a run ended or what cannot be
 * read, and `action` is what a press on the row may run for it, present only when the slug is whole.
 * `blocked` says why its dependencies keep the plan from starting, present exactly with that action.
 */
interface PanePlan {
  readonly state: PanePlanState
  readonly slug: string
  readonly title?: string
  readonly status: string
  readonly progress?: string
  readonly elapsed?: string
  readonly tokens?: string
  readonly note?: string
  readonly action?: PanePlanAction
  readonly blocked?: string
  /** What the plan needs, each as its plan number and a mark of where it stands: `0001 ✓ · 0003 ○`. */
  readonly needs?: string
  /** The plans still waiting on this one, by plan number: `0005, 0006`. */
  readonly frees?: string
}

interface PlanMetrics extends Pick<PanePlan, "elapsed" | "progress" | "tokens"> {
  readonly index: number
}

/** The base names the ordered rows with these metrics removed. The indices identify the live rows. */
interface LivePlanMetrics {
  readonly base: string
  readonly metrics: readonly PlanMetrics[]
}

/**
 * Every plan of the checkout. `total` counts them, and `digest` names exactly these rows in this
 * order, so the mod reads them only when they changed. The rows themselves never travel in the
 * model's reply, whose encoding leaves them out; the mod fills them from pages.
 * `empty` is the text of a checkout with no plans.
 */
interface PanePlanIndex {
  readonly total: number
  readonly digest: string
  readonly rows: readonly PanePlan[]
  readonly empty?: string
  readonly live?: LivePlanMetrics
}

/** The plan rows from `start` of the list named by `digest`; a digest not the engine's names the engine's, with no rows. */
interface PanePlanPage {
  readonly digest: string
  readonly start: number
  readonly rows: readonly PanePlan[]
}

/** What a page request names: the list it reads and the row it starts at. */
type PanePlansRequest = Pick<PanePlanPage, "digest" | "start">

const PLAN_INDEX_KEYS: ReadonlySet<string> = new Set(["total", "digest", "rows", "empty", "live"])
const PAGE_KEYS = ["digest", "start", "rows"] as const satisfies readonly (keyof PanePlanPage)[]
const PLAN_KEYS: ReadonlySet<string> = new Set([
  "state",
  "slug",
  "title",
  "status",
  "progress",
  "elapsed",
  "tokens",
  "note",
  "action",
  "blocked",
  "needs",
  "frees",
])

function isPanePlanState(value: unknown): value is PanePlanState {
  return PANE_PLAN_STATES.some((state) => state === value)
}

function isOptionalPlanAction(value: unknown): value is PanePlanAction | undefined {
  return value === undefined || PANE_PLAN_ACTIONS.some((action) => action === value)
}

/** Whether `blocked` is a bounded reason exactly when `action` is a blocked plan's. */
function isBlockedReason(
  action: PanePlanAction | undefined,
  blocked: unknown,
): blocked is string | undefined {
  if (action !== "blocked") {
    return blocked === undefined
  }
  return typeof blocked === "string" && blocked.length <= PANE_REASON_CHARACTERS
}

/** Encodes one page of plan rows as the JSON text the bridge carries. */
function encodePanePlanPage(page: PanePlanPage): string {
  return JSON.stringify(page)
}

/** The request text of one page of plan rows. */
function panePlansRequest(digest: string, start: number): string {
  return `${PANE_PLANS_REQUEST_ARGUMENT} ${digest} ${start}`
}

/** Parses a page request's exact form, or undefined for any other text. */
function parsePanePlansRequest(args: string): PanePlansRequest | undefined {
  const [argument, digest, start, ...rest] = args.split(" ")
  if (
    argument !== PANE_PLANS_REQUEST_ARGUMENT ||
    rest.length > 0 ||
    !isPaneDigest(digest) ||
    start === undefined ||
    !PANE_START_PATTERN.test(start)
  ) {
    return undefined
  }
  const first = Number(start)
  if (!isNonNegativeSafeInteger(first)) {
    return undefined
  }
  return { digest, start: first }
}

/**
 * Parses one plan row, or refuses it: a known state and action, bounded fields, a blocked reason
 * exactly with a blocked action, and no unknown key.
 */
function parsePlan(value: unknown): PanePlan | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, PLAN_KEYS))) {
    return undefined
  }
  const { state, slug, title, status, progress, elapsed, tokens, note, action, blocked } = value
  const { needs, frees } = value
  if (
    !(
      isPanePlanState(state) &&
      isPaneText(slug) &&
      typeof status === "string" &&
      isOptionalField(status) &&
      isOptionalText(title) &&
      isOptionalText(note) &&
      isOptionalText(needs) &&
      isOptionalText(frees) &&
      isOptionalField(progress) &&
      isOptionalField(elapsed) &&
      isOptionalField(tokens) &&
      isOptionalPlanAction(action) &&
      isBlockedReason(action, blocked)
    )
  ) {
    return undefined
  }
  return {
    state,
    slug,
    title,
    status,
    progress,
    elapsed,
    tokens,
    note,
    action,
    blocked,
    needs,
    frees,
  }
}

/** Each live position must name one row, once, in list order. */
function isLiveMetrics(value: unknown, total: number): value is LivePlanMetrics {
  const metric = recordOf<PlanMetrics>({
    index: required(isCount),
    elapsed: optional(isOptionalField),
    progress: optional(isOptionalField),
    tokens: optional(isOptionalField),
  })
  const live = parseShape<LivePlanMetrics>(value, {
    base: required(isPaneDigest),
    metrics: required(listOf(metric, MAX_LIVE_PLAN_METRICS)),
  })
  return (
    live !== undefined &&
    live.metrics.length > 0 &&
    live.metrics.every(
      ({ index }, position, metrics) =>
        index < total && index > (metrics[position - 1]?.index ?? -1),
    )
  )
}

/** Parses the plan index of a model's reply, or refuses it: that reply never carries a row. */
function parsePlanIndex(value: unknown): PanePlanIndex | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, PLAN_INDEX_KEYS))) {
    return undefined
  }
  const { total, digest, rows, empty, live } = value
  if (
    !(
      isNonNegativeSafeInteger(total) &&
      isPaneDigest(digest) &&
      isOptionalText(empty) &&
      (live === undefined || isLiveMetrics(live, total)) &&
      Array.isArray(rows) &&
      rows.length === 0
    )
  ) {
    return undefined
  }
  return { total, digest, rows: [], empty, live }
}

/**
 * Parses the JSON of one page of plan rows, or undefined when it is not one. Any row refused refuses
 * the page.
 */
function parsePanePlanPage(text: string): PanePlanPage | undefined {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value) || !hasExactKeys(parsed.value, PAGE_KEYS)) {
    return undefined
  }
  const { digest, start, rows } = parsed.value
  if (!(isPaneDigest(digest) && isNonNegativeSafeInteger(start) && Array.isArray(rows))) {
    return undefined
  }
  const plans = rows.map(parsePlan)
  if (!plans.every((plan) => plan !== undefined)) {
    return undefined
  }
  return { digest, start, rows: plans }
}

export type {
  LivePlanMetrics,
  PanePlan,
  PanePlanAction,
  PanePlanIndex,
  PanePlanPage,
  PanePlanState,
  PanePlansRequest,
  PlanMetrics,
}
export {
  encodePanePlanPage,
  MAX_LIVE_PLAN_METRICS,
  PANE_PLAN_ACTIONS,
  PANE_PLAN_STATES,
  PANE_PLANS_REQUEST_ARGUMENT,
  panePlansRequest,
  parsePanePlanPage,
  parsePanePlansRequest,
  parsePlanIndex,
}
