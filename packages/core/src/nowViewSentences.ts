/**
 * The one sentence under a block's rail, in the words the design approves: how far the tasks have
 * come, how the final gates stand, the opening of a cause, and where a request waits.
 */

import type { CardAgent } from "./cardAgents.ts"
import { countOf } from "./countText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_NOTE_CHARACTERS, NOW_SENTENCE_CAUSE_CHARACTERS } from "./nowViewBounds.ts"
import { requestName } from "./nowViewCards.ts"
import type { NowContext } from "./nowViewContext.ts"
import { oneLine } from "./nowViewText.ts"
import type { NowProgress } from "./nowViewTypes.ts"
import { INTEGRATION_CARD } from "./taskStages.ts"

/** What a block says while the run it shows is being stopped. */
const STOPPING_SENTENCE = "Interrupting the work and saving the run."
/** What a delivered plan's block says while its run only looks at the request. */
const LOOKING_SENTENCE = "Looking at the request."

/** `2 of 7 tasks landed · 3 running`, with ` · 1 failed` when any task failed. */
function implementingSentence(progress: NowProgress): string {
  const parts = [
    `${progress.done} of ${countOf(progress.total, "task")} landed`,
    `${progress.working} running`,
  ]
  if (progress.failed > 0) {
    parts.push(`${progress.failed} failed`)
  }
  return parts.join(" · ")
}

/**
 * How the final gates stand, from the gate rows of the integration card: `2 of 3 passed`, then
 * ` · 1 running` and ` · 1 failed`, which reads ` · 1 being corrected` while an architect is at
 * work on the card. Undefined when the card holds no gate row.
 */
function gatesSentence(ctx: NowContext, plan: DashboardPlan): string | undefined {
  const agents: readonly CardAgent[] =
    ctx.runs.get(plan.slug)?.record?.cards[INTEGRATION_CARD]?.agents ?? []
  const gates = agents.filter((agent) => agent.kind === "gate")
  if (gates.length === 0) {
    return undefined
  }
  const count = (state: CardAgent["state"]) => gates.filter((gate) => gate.state === state).length
  const parts = [`${count("done")} of ${gates.length} passed`]
  if (count("running") > 0) {
    parts.push(`${count("running")} running`)
  }
  const correcting = agents.some(
    (agent) => agent.kind === "role" && agent.role === "architect" && agent.state === "running",
  )
  if (count("failed") > 0 && correcting) {
    parts.push(`${count("failed")} being corrected`)
  } else if (count("failed") > 0) {
    parts.push(`${count("failed")} failed`)
  }
  return parts.join(" · ")
}

/** The opening of `cause`, on one line cut to a few words, or `fallback` when no cause is known. */
function causeSentence(cause: string | undefined, fallback: string): string {
  const line = oneLine(cause ?? "", NOW_SENTENCE_CAUSE_CHARACTERS)
  if (line === "") {
    return fallback
  }
  return line
}

/**
 * `request #57 · answering the review` while a feedback round is live, `request #57 · awaiting its
 * review` while the request waits, and the sentence of the host's own step while the run only looks at
 * the request or is stopping.
 */
function reviewSentence(plan: DashboardPlan): string {
  if (plan.execution === "stop requested") {
    return STOPPING_SENTENCE
  }
  if (plan.checkpoint?.delivery?.round !== undefined || plan.execution === "running") {
    return oneLine(`${requestName(plan)} · answering the review`, NOW_NOTE_CHARACTERS)
  }
  if (plan.execution === "starting") {
    return LOOKING_SENTENCE
  }
  return oneLine(`${requestName(plan)} · awaiting its review`, NOW_NOTE_CHARACTERS)
}

export { causeSentence, gatesSentence, implementingSentence, reviewSentence, STOPPING_SENTENCE }
