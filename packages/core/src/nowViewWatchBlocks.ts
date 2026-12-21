/**
 * What the watch adds to the blocks of the Now view: the block of a pass that could not do
 * something, which stays until a pass does without a failure, and the stop of a running watch on the
 * blocks of its own work.
 */
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { railOf } from "./nowViewRail.ts"
import { ageOfMs, ageText, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAction, NowRail, NowStep, NowSubject, NowTone } from "./nowViewTypes.ts"
import { unwatchAction } from "./nowViewWatchLine.ts"

/** The stop of the running watch, or none when no watch runs or it already ends. */
function watchStops(ctx: NowContext): NowAction[] {
  const { watch } = ctx.inputs
  if (watch.kind !== "on" || watch.stopping) {
    return []
  }
  return [unwatchAction(watch.item)]
}

/** The rail of the watch's own work: a tracker item's at `step`, or a plan's run without a tracker. */
function watchRail(ctx: NowContext, step: NowStep, tone: NowTone): NowRail {
  if (ctx.inputs.settings.source === undefined) {
    return railOf(ctx, "run", "implement", tone)
  }
  return railOf(ctx, "item", step, tone)
}

/** What a block of the watch's own work is about. */
function watchSubject(item: string | undefined): NowSubject {
  if (item === undefined) {
    return { title: "The watch" }
  }
  return { title: `Item ${itemLabel(item)}` }
}

/** The block of a watch whose last pass could not do something. */
function watchTroubleDrafts(ctx: NowContext): NowDraft[] {
  const { watch } = ctx.inputs
  if (watch.kind !== "on" || watch.trouble === undefined || watch.stopping) {
    return []
  }
  const { trouble, retryAt, nowSince, item } = watch
  // A time the service named is waited for; any other failure may need a person.
  const timed = retryAt !== undefined
  let tone: NowTone = "failed"
  if (timed) {
    tone = "wait"
  }
  let headline = "Watch is held up"
  let waits: string | undefined
  if (retryAt !== undefined) {
    headline = "Watch waits to retry"
    waits = `the watch tries again in ${ageOfMs(Math.max(0, retryAt - ctx.now))}`
  }
  let state: "working" | "needs you" = "needs you"
  let group: "working" | "needs" = "needs"
  if (timed) {
    state = "working"
    group = "working"
  }
  return [
    {
      block: {
        id: "watch:trouble",
        state,
        subject: watchSubject(item),
        rail: watchRail(ctx, "read", tone),
        headline,
        sentence: oneLine(trouble, NOW_NOTE_CHARACTERS),
        ...(waits !== undefined && { waits }),
        ...(nowSince !== undefined && { clock: ageText(ctx.now, nowSince) }),
        sections: [],
        actions: watchStops(ctx),
      },
      group,
      at: nowSince ?? ctx.now,
      slugs: [],
    },
  ]
}

export { watchRail, watchStops, watchTroubleDrafts }
