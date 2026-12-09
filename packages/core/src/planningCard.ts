/**
 * The card of one planning, kept for a progress view: its phase as the card's stage, and one row for
 * each planning role session, waiting, at work, then done or failed. A planning run carries a
 * {@link PlanningCardPort}: a host-driven planning's caller opens it, and a model-led planning's run
 * opens its own on its first operation and keeps it, waiting for the chat between the model's tool
 * calls, until the run ends. The item reading runs its readers through the same role sessions and
 * keeps its own card, so a role never reports itself. Reporting never changes the planning: a card
 * that cannot be built or written is logged and the planning goes on.
 */
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import { noop } from "./noop.ts"
import { workCardLine } from "./workCardLine.ts"
import { withChangedRow, withRow } from "./workCardRows.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  type WorkCard,
  type WorkCardWriter,
  type WorkRow,
} from "./workCardShape.ts"
import { workCardWriter } from "./workCards.ts"

/** The phase of a planning a card shows: `DirectPlanningPhase`, structurally, and an optional note of its own. */
interface PlanningCardPhase {
  readonly phase: string
  readonly plans?: number
  readonly branch?: string
  readonly note?: string
}

/** What a model-led planning's card says between two tool calls of the chat's model. */
const WAITING_FOR_CHAT_NOTE = "waiting for this chat"

/** The phase of a model-led planning between operations: the chat decides what comes next. */
const WAITING_FOR_CHAT_PHASE: PlanningCardPhase = {
  phase: "deciding",
  note: WAITING_FOR_CHAT_NOTE,
}

/** What a planning card is told. */
type PlanningInput =
  | { readonly kind: "phase"; readonly phase: PlanningCardPhase | undefined }
  | { readonly kind: "role-queued"; readonly id: string; readonly name: string }
  | { readonly kind: "role-running"; readonly id: string; readonly model: string }
  | { readonly kind: "role-ended"; readonly id: string; readonly failure?: string }

/** What one planning role reports of itself: its session started, and how its work ended. */
interface PlanningRoleRow {
  readonly running: (model: string) => void
  /** The role ended: with the failure's words when it failed, done otherwise. */
  readonly ended: (failure?: string) => void
}

/** What a planning run reports to its card, and the end that removes it. */
interface PlanningCardPort {
  /** Start saving the card under the repository `root` belongs to. */
  readonly bind: (root: string) => void
  readonly phase: (phase: PlanningCardPhase | undefined) => void
  /** Add the row of a role waiting for a slot; the role reports the rest through the row it gets. */
  readonly role: (name: string) => PlanningRoleRow
  /** Removes the card; settles once its writes did, and never rejects. */
  readonly end: () => Promise<void>
}

/** The id of the card of the planning of the conversation `sessionId`. */
function planningCardId(sessionId: string): string {
  return `planning:${sessionId}`
}

/** The card of a planning of `objective` that starts at `at`, in its discovery. */
function planningCard(
  start: { sessionId: string; objective: string },
  at: number,
  writer: WorkCardWriter,
): WorkCard {
  return {
    id: planningCardId(start.sessionId),
    kind: "planning",
    title: printableStart(start.objective, MAX_WORK_TEXT_CHARACTERS),
    stage: "discovering",
    startedAt: at,
    updatedAt: at,
    rows: [],
    writer,
  }
}

function afterPhase(card: WorkCard, phase: PlanningCardPhase | undefined): WorkCard {
  if (phase === undefined) {
    return card
  }
  const { note: _note, ...rest } = card
  if (phase.plans !== undefined) {
    return { ...rest, stage: phase.phase, note: countOf(phase.plans, "plan") }
  }
  const text = phase.branch ?? phase.note
  if (text !== undefined) {
    return { ...rest, stage: phase.phase, note: printableStart(text, MAX_WORK_NOTE_CHARACTERS) }
  }
  return { ...rest, stage: phase.phase }
}

function afterRole(
  card: WorkCard,
  input: Exclude<PlanningInput, { kind: "phase" }>,
  at: number,
): WorkCard {
  if (input.kind === "role-queued") {
    const name = printableStart(input.name, MAX_WORK_TEXT_CHARACTERS)
    return { ...card, rows: withRow(card.rows, { id: input.id, name, state: "queued" }) }
  }
  if (input.kind === "role-running") {
    const rows = withChangedRow(
      card.rows,
      input.id,
      (row): WorkRow => ({ ...row, state: "running", startedAt: at }),
    )
    return {
      ...card,
      model: card.model ?? printableStart(input.model, MAX_WORK_TEXT_CHARACTERS),
      rows,
    }
  }
  const rows = withChangedRow(card.rows, input.id, (row): WorkRow => {
    if (input.failure === undefined) {
      return { ...row, state: "done", endedAt: at }
    }
    const note = printableStart(input.failure, MAX_WORK_NOTE_CHARACTERS)
    return { ...row, state: "failed", endedAt: at, ...(note !== "" && { note }) }
  })
  return { ...card, rows }
}

/** The card after one phase or role report at `at`; a report for a row the card lacks changes nothing. */
function reducedPlanningCard(card: WorkCard, input: PlanningInput, at: number): WorkCard {
  if (input.kind === "phase") {
    return afterPhase(card, input.phase)
  }
  return afterRole(card, input, at)
}

/** The port of a planning that reports nowhere, for a card that could not be built. */
const NO_PLANNING_CARD: PlanningCardPort = {
  bind: noop,
  phase: noop,
  role: () => ({ running: noop, ended: noop }),
  end: () => Promise.resolve(),
}

/** Open the card of the planning of `objective` in the conversation `sessionId`; it is saved once bound. */
function openPlanningCard(
  start: { sessionId: string; objective: string },
  log: (message: string) => void,
): PlanningCardPort {
  try {
    const line = workCardLine(planningCard(start, Date.now(), workCardWriter()), log)
    let rows = 0
    const tell = (input: PlanningInput): void =>
      line.update((card, at) => reducedPlanningCard(card, input, at))
    return {
      bind: line.bind,
      phase: (phase) => tell({ kind: "phase", phase }),
      role: (name) => {
        rows += 1
        const id = `role:${rows}`
        tell({ kind: "role-queued", id, name })
        return {
          running: (model) => tell({ kind: "role-running", id, model }),
          ended: (failure) =>
            tell({ kind: "role-ended", id, ...(failure !== undefined && { failure }) }),
        }
      },
      end: line.end,
    }
  } catch (error) {
    log(`the card of the planning of ${start.sessionId} was not kept: ${errorMessage(error)}`)
    return NO_PLANNING_CARD
  }
}

export type { PlanningCardPhase, PlanningCardPort, PlanningInput, PlanningRoleRow }
export {
  openPlanningCard,
  planningCard,
  planningCardId,
  reducedPlanningCard,
  WAITING_FOR_CHAT_NOTE,
  WAITING_FOR_CHAT_PHASE,
}
