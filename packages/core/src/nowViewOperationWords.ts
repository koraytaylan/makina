/** The words of an operation's block in the Now view: its headline, tone and group, and its sentence. */
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { AUTO_MODE_OPERATION } from "./modeControl.ts"
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowGroup } from "./nowViewContext.ts"
import { oneLine } from "./nowViewText.ts"
import type { NowBlockState, NowTone } from "./nowViewTypes.ts"
import type { OperationCard } from "./operationRecords.ts"
import { type OperationState, operationEnded } from "./operationShape.ts"

/** What a block says while the operation it shows is being stopped. */
const STOPPING_SENTENCE = "Interrupting the work."
/** What a block waiting for its chat says it waits for. */
const CHAT_WAITS = "this chat's next step continues it"
/** What an ended operation with no cause says. */
const NO_CAUSE = "It ended without a result."
/** What work says whose process ended without settling it. */
const PROCESS_ENDED = "The process doing this ended before it finished."

/** What a stop of work that is no run asks before it, by the name of the operation. */
const STOP_QUESTIONS: Readonly<Record<string, (title: string) => string>> = {
  [AUTO_MODE_OPERATION]: () =>
    "Stop auto mode? It starts no further plan; a plan it runs now keeps running, with its own stop.",
  Resume: (title) => `Stop the resume of ${title}? makina does not resume it by itself again.`,
  "Item start": (title) => `Stop the start? ${title} is not started.`,
}

/** An operation the view shows, with the state it shows it in. */
interface Shown {
  readonly card: OperationCard
  readonly state: OperationState
}

/** The words, tone and group of a block, by the state of its operation. */
interface Words {
  readonly headline: string
  readonly tone: NowTone
  readonly state: NowBlockState
  readonly group: NowGroup
  readonly waits?: string
}

/** The words of an operation that ended without what it was asked. */
const END_WORDS: Readonly<Record<string, { headline: string; tone: NowTone }>> = {
  failed: { headline: "failed", tone: "failed" },
  rejected: { headline: "rejected", tone: "failed" },
  answers: { headline: "needs your answers", tone: "wait" },
  interrupted: { headline: "interrupted", tone: "failed" },
  action: { headline: "needs you", tone: "failed" },
}

function words({ card, state }: Shown): Words {
  const { name, running, repair } = card.operation
  if (operationEnded(state)) {
    const ended = END_WORDS[state]
    return {
      headline: `${name} ${ended.headline}`,
      tone: ended.tone,
      state: "needs you",
      group: "needs",
    }
  }
  let live: Pick<Words, "state" | "group" | "tone"> = {
    state: "working",
    group: "working",
    tone: "work",
  }
  if (repair) {
    live = { state: "repairing", group: "repairing", tone: "repair" }
  }
  if (state === "chat") {
    return {
      ...live,
      headline: `${running} \u00b7 waiting for this chat`,
      tone: "wait",
      waits: CHAT_WAITS,
    }
  }
  if (state === "person") {
    return { headline: "Waiting for you", tone: "wait", state: "needs you", group: "needs" }
  }
  if (state === "stopping") {
    return { ...live, headline: "Stopping", tone: "wait" }
  }
  return { ...live, headline: running }
}

/** The one sentence under an operation's rail: what it does now, or why it ended. */
function sentence({ card, state }: Shown): string {
  const { cause, name, repair, summary } = card.operation
  if (state === "answers" && repair) {
    return `Type /${REPAIR_COMMAND_NAME} again with your answers.`
  }
  // The card says it ended, and the file does not: its process died.
  if (state === "interrupted" && !operationEnded(card.operation.state)) {
    return PROCESS_ENDED
  }
  if (operationEnded(state)) {
    return oneLine(summary ?? cause ?? NO_CAUSE, NOW_NOTE_CHARACTERS)
  }
  if (state === "stopping") {
    return STOPPING_SENTENCE
  }
  return oneLine(card.note ?? `${name} is under way.`, NOW_NOTE_CHARACTERS)
}

export type { Shown }
export { END_WORDS, STOP_QUESTIONS, sentence, words }
