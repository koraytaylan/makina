/** The pieces every block of the Now view is made of: its rail, its subject, its progress and its actions. */
import { countOf } from "./countText.ts"
import { MAX_NOW_URL_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import type { TaskScope } from "./nowViewTasks.ts"
import { itemLabel, oneLine, SOURCE_LABELS, tokensText } from "./nowViewText.ts"
import type {
  NowItemRef,
  NowProgress,
  NowRail,
  NowStep,
  NowSubject,
  NowTone,
} from "./nowViewTypes.ts"
import {
  type RunTaskStatus,
  runTaskProgressText,
  runTaskTally,
  runTaskTallyCount,
} from "./runTaskView.ts"

/** How a block names the tracker item `key` it is about, beside the plans and branches it names. */
function itemSubjectKey(key: string): string {
  return `item:${key}`
}

/** The item a tracker record names, for a card or a block that belongs to it. */
function itemRef(record: NowIntake): NowItemRef {
  const { url: address } = record
  let url = ""
  if (address.length <= MAX_NOW_URL_CHARACTERS) {
    url = address
  }
  return {
    key: record.key,
    label: itemLabel(record.key),
    title: oneLine(record.title, NOW_TITLE_CHARACTERS),
    source: record.source,
    sourceLabel: SOURCE_LABELS[record.source],
    url,
  }
}

/**
 * Which rail a piece of work walks: a tracker item's, a plan's own run, or a planning and its proposal;
 * the first two as `delivered` when the plan already has a request, which keeps the `in review` step
 * whatever the settings say now.
 */
type RailKind = "item" | "run" | "proposal" | "delivered item" | "delivered run"

/** The rails that start with the reading of an item. */
const ITEM_RAILS: ReadonlySet<RailKind> = new Set(["item", "delivered item"])
/** The rails of a plan that has a request. */
const DELIVERED_RAILS: ReadonlySet<RailKind> = new Set(["delivered item", "delivered run"])

/** The rail of work that has an owning item, or of a plan's own run when `owner` is absent; `delivered` when it has a request. */
function railKindOf(owner: NowIntake | undefined, delivered = false): RailKind {
  if (owner === undefined && delivered) {
    return "delivered run"
  }
  if (owner === undefined) {
    return "run"
  }
  if (delivered) {
    return "delivered item"
  }
  return "item"
}

/** The step a rail ends on: tracker closure when configured, landing otherwise. */
function endStep(ctx: NowContext, kind: RailKind): NowStep {
  if (ITEM_RAILS.has(kind) && !ctx.inputs.settings.skipsTrackerCompletion) {
    return "closed"
  }
  return "landed"
}

/**
 * The steps of a piece of work and the current one. An item's work reads first; a proposal plans,
 * then waits for approval. A request is made when the
 * settings deliver one, and a plan that already has one keeps the step either way.
 */
function railOf(ctx: NowContext, kind: RailKind, current: NowStep, tone: NowTone): NowRail {
  const steps: NowStep[] = []
  if (kind === "proposal") {
    steps.push("plan", "approve")
  } else {
    if (ITEM_RAILS.has(kind)) {
      steps.push("read", "approve")
    }
    steps.push("implement", "gates")
    if (ctx.inputs.settings.delivers || DELIVERED_RAILS.has(kind)) {
      steps.push("in review")
    }
    steps.push(endStep(ctx, kind))
  }
  // A landed plan's work is past every step, whatever its rail ends on.
  let at = steps.indexOf(current)
  if (current === "landed" && at < 0) {
    at = steps.length - 1
  }
  return { steps, current: Math.max(0, at), tone }
}

/** The subject of a block about `plan`: its tracker item when it has one, else the plan itself. The aside is the plan's slug. */
function planSubject(
  plan: { slug: string; title: string },
  owner: NowIntake | undefined,
): NowSubject {
  const planRef = { slug: plan.slug, title: oneLine(plan.title, NOW_TITLE_CHARACTERS) }
  if (owner === undefined) {
    return { title: planRef.title, aside: plan.slug, plan: planRef }
  }
  const item = itemRef(owner)
  return { label: item.label, title: item.title, aside: plan.slug, item, plan: planRef }
}

/** The subject of a block about an item that has no approved plan yet: its source is the aside. */
function itemSubject(record: NowIntake): NowSubject {
  const item = itemRef(record)
  return { label: item.label, title: item.title, aside: item.sourceLabel, item }
}

/** How far the plan's tasks have come: the counter, the tally and the tokens spent. */
function progressOf(scope: TaskScope): NowProgress {
  const statuses = scope.facts.map((fact): RunTaskStatus => fact.task.status)
  const tally = runTaskTally(statuses)
  const tokens = tokensText(scope.plan.tokens)
  return {
    counter: runTaskProgressText(tally).counter,
    done: tally.done,
    failed: tally.failed,
    working: runTaskTallyCount(tally, "in_progress"),
    total: statuses.length,
    tally,
    ...(tokens !== undefined && { tokens }),
  }
}

/** `3 tasks`, as the sentences count them. */
function tasksText(count: number): string {
  return countOf(count, "task")
}

export type { RailKind }
export {
  itemRef,
  itemSubject,
  itemSubjectKey,
  planSubject,
  progressOf,
  railKindOf,
  railOf,
  tasksText,
}
