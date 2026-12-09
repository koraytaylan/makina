/** The pieces every block of the Now view is made of: its rail, its subject, its progress and its actions. */
import { countOf } from "./countText.ts"
import { NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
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

/** The longest address a view keeps whole; a longer one is not shown, since a cut one opens another page. */
const MAX_URL_CHARACTERS = 300

/** The item a tracker record names, for a card or a block that belongs to it. */
function itemRef(record: NowIntake): NowItemRef {
  const { url: address } = record
  let url = ""
  if (address.length <= MAX_URL_CHARACTERS) {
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

/** Which rail a piece of work walks: a tracker item's, a plan's own run, or a planning and its proposal. */
type RailKind = "item" | "run" | "proposal"

/** The rail of work that has an owning item, or of a plan's own run when `owner` is absent. */
function railKindOf(owner: NowIntake | undefined): RailKind {
  if (owner === undefined) {
    return "run"
  }
  return "item"
}

/**
 * The steps of a piece of work and the current one. An item's work reads first and ends closed; a
 * plan's own run ends landed; a proposal plans, then waits for approval. A request is made only when
 * the settings deliver one.
 */
function railOf(ctx: NowContext, kind: RailKind, current: NowStep, tone: NowTone): NowRail {
  const steps: NowStep[] = []
  if (kind === "proposal") {
    steps.push("plan", "approve")
  } else {
    if (kind === "item") {
      steps.push("read", "approve")
    }
    steps.push("implement", "gates")
    if (ctx.inputs.settings.delivers) {
      steps.push("in review")
    }
    steps.push(RAIL_END[kind])
  }
  return { steps, current: Math.max(0, steps.indexOf(current)), tone }
}

/** The last step of each rail that has one. */
const RAIL_END: Readonly<Record<"item" | "run", NowStep>> = { item: "closed", run: "landed" }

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
export { itemRef, itemSubject, planSubject, progressOf, railKindOf, railOf, tasksText }
