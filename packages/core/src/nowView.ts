/**
 * The Now view: what is under way in one checkout, as one plain data value both hosts draw. `nowView`
 * is pure over the data a host has loaded (`loadNowView` in `nowViewLoad.ts` loads it); it holds each
 * piece of work as a block with its rail, its sentence and its lists, orders the blocks that need a
 * person first, and bounds everything it holds.
 */

import { AUTO_LINE, bandOf, hintOf, idleOf, stateOf } from "./nowViewBand.ts"
import {
  MAX_NEEDS_BLOCKS,
  MAX_NOW_BLOCKS,
  MAX_NOW_FAILURES,
  NOW_FAILURE_CHARACTERS,
} from "./nowViewBounds.ts"
import { type NowContext, type NowDraft, type NowGroup, nowContext } from "./nowViewContext.ts"
import type { NowViewInputs } from "./nowViewInputs.ts"
import { itemDrafts } from "./nowViewItem.ts"
import { isActiveWork, openReasons } from "./nowViewOpen.ts"
import { withOperations } from "./nowViewOperation.ts"
import { quietSections } from "./nowViewQuiet.ts"
import { runDraft } from "./nowViewRun.ts"
import { oneLine, workListingNote } from "./nowViewText.ts"
import type { NowView, NowWatch } from "./nowViewTypes.ts"
import { watchTroubleDrafts } from "./nowViewWatchBlocks.ts"
import { watchOf } from "./nowViewWatchLine.ts"
import { isOperationCard, operationLive } from "./operationRecords.ts"
import { ITEM_RUN_OPERATION, WATCH_OPERATION } from "./operationShape.ts"

/** Queued work shares the working rail but follows all live work and reviews. */
const GROUP_ORDER: readonly (NowGroup | "waiting")[] = [
  "needs",
  "repairing",
  "working",
  "review",
  "waiting",
]

/** Every draft the inputs make: the work before a run, then each plan's run. */
function allDrafts(ctx: NowContext): NowDraft[] {
  const drafts = itemDrafts(ctx)
  for (const plan of ctx.published) {
    const draft = runDraft(ctx, plan)
    if (draft !== undefined) {
      drafts.push(draft)
    }
  }
  drafts.push(...watchTroubleDrafts(ctx))
  return withOperations(ctx, drafts)
}

function displayGroup(draft: NowDraft): NowGroup | "waiting" {
  if (draft.group === "working" && !isActiveWork(draft.block)) {
    return "waiting"
  }
  return draft.group
}

/** Keep the newest drafts first within each group. */
function ordered(drafts: readonly NowDraft[]): NowDraft[] {
  const groups = Map.groupBy(drafts, displayGroup)
  return GROUP_ORDER.flatMap((group) => groups.get(group)?.sort((a, b) => b.at - a.at) ?? [])
}

/** The line of a plan whose record cannot be read, with the cause when there is one. */
function unreadableLine(slug: string, cause: string | undefined): string {
  if (cause === undefined) {
    return `${slug}: its record cannot be read`
  }
  return `${slug}: its record cannot be read: ${cause}`
}

/** The lines of what could not be read: the loader's, and each plan's, run's and the tracker's own. */
function failureLines(ctx: NowContext): string[] {
  const { inputs } = ctx
  const lines = [...inputs.failures]
  for (const plan of inputs.plans) {
    const error = plan.checkpointError ?? plan.readError
    const quiet = plan.execution === "not started" || plan.execution === "complete"
    if (plan.invalidRecord === true) {
      lines.push(unreadableLine(plan.slug, error))
    } else if (error !== undefined && quiet) {
      lines.push(`${plan.slug}: ${error}`)
    }
  }
  for (const run of inputs.runs) {
    if (run.error !== undefined) {
      lines.push(`${run.slug}: its run cannot be shown: ${run.error}`)
    }
  }
  if (inputs.work?.error !== undefined) {
    lines.push(`The tracker's work could not be read in full: ${inputs.work.error}`)
  }
  return lines.slice(0, MAX_NOW_FAILURES).map((line) => oneLine(line, NOW_FAILURE_CHARACTERS))
}

/** `watch` as the view says it: one whose resume failed says so instead of that it will resume. */
function notResumed(inputs: NowViewInputs, watch: NowWatch): NowWatch {
  const failed = inputs.workCards
    .filter(isOperationCard)
    .some(
      (card) =>
        !operationLive(card) &&
        (card.operation.name === WATCH_OPERATION || card.operation.name === ITEM_RUN_OPERATION),
    )
  if (watch.kind !== "resumes" || !failed) {
    return watch
  }
  return { ...watch, text: "The watch was on and was not resumed." }
}

/** The view of `inputs` at `now`. */
function nowView(inputs: NowViewInputs, now: number): NowView {
  const ctx = nowContext(inputs, now)
  const drafts = ordered(allDrafts(ctx))
  const watch = notResumed(inputs, watchOf(inputs.watch, inputs.settings.selection, now))
  const state = stateOf(
    drafts.map((draft) => draft.block),
    inputs.watch,
    inputs.auto,
  )
  const needs = drafts.filter((draft) => draft.group === "needs")
  const demoted = new Set(needs.slice(MAX_NEEDS_BLOCKS))
  const kept = drafts.filter((draft) => !demoted.has(draft))
  const shown = kept.slice(0, MAX_NOW_BLOCKS)
  const blocks = shown.map((draft) => draft.block)
  const slugs = new Set(drafts.flatMap((draft) => draft.slugs))
  const items = inputs.work && inputs.work.items.length + inputs.work.more
  let hint = hintOf(state, blocks, watch, inputs.watch)
  if (ctx.intakeQueueBlocked && state === "watching") {
    hint = "The watch's intake queue cannot be read in full."
  }
  return {
    state,
    blocks,
    moreBlocks: kept.length - shown.length,
    quiet: quietSections(ctx, slugs, [...demoted]),
    ...(shown.length === 0 && { idle: idleOf(inputs.watch, watch, inputs.auto) }),
    hint: [workListingNote(inputs.work), inputs.work?.refresh, hint].filter(Boolean).join(" "),
    counts: {
      plans: inputs.plans.filter((plan) => plan.invalidRecord !== true).length,
      ...(items !== undefined && { items }),
    },
    ...(bandOf(shown[0]) !== undefined && { band: bandOf(shown[0]) }),
    watch,
    failures: failureLines(ctx),
    ...(inputs.auto && { auto: AUTO_LINE }),
    opens: openReasons(blocks),
  }
}

export { nowView }
