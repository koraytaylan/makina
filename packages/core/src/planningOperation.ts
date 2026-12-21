/**
 * A planning on the Now view, as an operation: from the moment it is accepted until it settles. It
 * says what runs now, waits for the chat or the person when they have the turn, carries a row for
 * each planning role and can be stopped; a planning that ends without a reviewed batch keeps why on
 * screen, with what to do next. Reporting never changes the planning.
 */
import { countOf } from "./countText.ts"
import { draftRepairReference } from "./draftRepair.ts"
import { noop } from "./noop.ts"
import { type Operation, startOperation } from "./operation.ts"
import type { OperationOutcome } from "./operationCards.ts"
import type { OperationLiveState, OperationRetry } from "./operationShape.ts"
import type { PlanningRecord } from "./planningTypes.ts"

/** Where a planning stands: what runs now, or whose turn it is. */
type PlanningStep =
  | { readonly kind: "restating" | "preparing" | "discovered" }
  | { readonly kind: "loading" | "discovering" | "revising" | "deciding" }
  | { readonly kind: "author-failed"; readonly cause: string }
  | { readonly kind: "authoring"; readonly plans?: number }
  | {
      readonly kind: "correcting"
      readonly slug: string
      readonly round: number
      readonly rounds: number
    }
  | { readonly kind: "integrating"; readonly round: number; readonly rounds: number }
  | {
      readonly kind: "reauthoring"
      readonly plans: number
      readonly round: number
      readonly rounds: number
    }

/** How a planning ended without a reviewed batch. `record` is its batch, once it has a branch. */
type PlanningClose =
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unanswered"; readonly questions: readonly string[] }
  | {
      readonly kind: "failed" | "interrupted"
      readonly cause: string
      readonly record?: PlanningRecord
    }

/** What one planning role reports of itself: its session started, and how its work ended. */
interface PlanningRoleRow {
  readonly running: (model: string) => void
  /** The role ended: with the failure's words when it failed, done otherwise. */
  readonly ended: (failure?: string) => void
}

/** What a planning reports of itself, and its end. */
interface PlanningView {
  /** Aborted when a person asks to stop this planning. */
  readonly stopped: AbortSignal
  readonly step: (step: PlanningStep) => void
  /** Say the planning branch and plans, once authoring created them. */
  readonly batch: (record: PlanningRecord) => void
  /** Add a line to the card's log: a role's recovery step, or how long its turn has run. */
  readonly note: (text: string) => void
  /** Add the row of a role waiting for a slot; the role reports the rest through the row it gets. */
  readonly role: (name: string) => PlanningRoleRow
  /**
   * End it; with no `close`, or once a person stopped it, nothing stays on screen. Idempotent: only
   * the first end counts. Never rejects.
   */
  readonly end: (close?: PlanningClose) => Promise<void>
}

/** A step's stage word, sentence and whose turn it is. */
interface StepWords {
  readonly stage: string
  readonly note: string
  readonly state: OperationLiveState
}

const ASKED = "If the chat asked a question, answer it there."

function chat(note: string, stage = "deciding"): StepWords {
  return { stage, note, state: "chat" }
}

function working(stage: string, note: string): StepWords {
  return { stage, note, state: "working" }
}

/** The words of the steps that need no count of their own. */
const FIXED_STEPS = {
  restating: chat(`This chat restates the goal first. ${ASKED}`, "discovering"),
  preparing: chat(`This chat starts the discovery next. ${ASKED}`, "discovering"),
  discovered: chat(`Discovery is done. ${ASKED}`),
  loading: working("discovering", "Loading the factory settings and the planner models."),
  discovering: working(
    "discovering",
    "The architect reads the repository to split the goal into plans.",
  ),
  revising: working("discovering", "The architect revises the plans for your decisions."),
  deciding: {
    stage: "deciding",
    note: "Answer the planning questions in the dialog.",
    state: "person",
  },
} as const satisfies Record<string, StepWords>

function authoringNote(plans: number | undefined): string {
  if (plans === undefined) {
    return "The architects write the plans."
  }
  return `The architects write ${countOf(plans, "plan")}.`
}

function stepWords(step: PlanningStep): StepWords {
  switch (step.kind) {
    case "author-failed":
      return chat(`The last authoring call failed: ${step.cause}`)
    case "authoring":
      return working("authoring", authoringNote(step.plans))
    case "correcting":
      return working("authoring", `Correcting ${step.slug}: round ${step.round} of ${step.rounds}.`)
    case "integrating":
      return working(
        "reviewing",
        `Reviewing how the plans fit together: round ${step.round} of ${step.rounds}.`,
      )
    case "reauthoring":
      return working(
        "authoring",
        `Correcting ${countOf(step.plans, "plan")} after integration review round ${step.round} of ${step.rounds}.`,
      )
    default:
      return FIXED_STEPS[step.kind]
  }
}

const NOTHING_PLANNED = "Planning did not finish and no branch was created. Start it again."
const NOT_REVIEWED = "The plans are not reviewed yet. Repair them to finish the review."
const DECLINED = "The planner declined the goal. Change it and run /makina-plan again."
const UNANSWERED = "The questions were not answered, so nothing was planned."

/** The action that plans the same goal again. */
function planAgain(objective: string): OperationRetry {
  return { kind: "plan", label: "start again", target: objective.replaceAll(/\s+/gu, " ").trim() }
}

/** The action that reviews the batch a planning left behind. */
function repairOf(record: PlanningRecord): OperationRetry {
  return { kind: "repair", label: "repair it", target: draftRepairReference(record) }
}

/** What stays on screen of a planning that ended as `close` says. */
function closeOutcome(close: PlanningClose, objective: string): OperationOutcome {
  if (close.kind === "rejected") {
    return { state: "rejected", cause: close.reason, summary: DECLINED }
  }
  if (close.kind === "unanswered") {
    return {
      state: "answers",
      summary: UNANSWERED,
      questions: close.questions,
      retry: planAgain(objective),
    }
  }
  const { kind: state, cause, record } = close
  if (record?.branch) {
    return { state, cause, summary: NOT_REVIEWED, retry: repairOf(record) }
  }
  return { state, cause, summary: NOTHING_PLANNED, retry: planAgain(objective) }
}

/** The role rows of `operation`, and the model its first role runs on. */
function roleRows(operation: Operation): PlanningView["role"] {
  let rows = 0
  let modelSaid = false
  return (name) => {
    rows += 1
    const id = `role:${rows}`
    let model: string | undefined
    const report = (state: "queued" | "running" | "done" | "failed", note?: string): void =>
      operation.agent({
        id,
        kind: "role",
        role: name,
        state,
        at: Date.now(),
        ...(model !== undefined && { model }),
        ...(note !== undefined && { note }),
      })
    report("queued")
    return {
      running: (chosen) => {
        model = chosen
        if (!modelSaid) {
          modelSaid = true
          operation.doing({ model: chosen })
        }
        report("running")
      },
      ended: (failure) => {
        if (failure === undefined) {
          report("done")
          return
        }
        report("failed", failure)
      },
    }
  }
}

/** The view of a planning that reports nowhere, for a location with no repository to report under. */
const NO_PLANNING_VIEW: PlanningView = {
  stopped: new AbortController().signal,
  step: noop,
  batch: noop,
  note: noop,
  role: () => ({ running: noop, ended: noop }),
  end: () => Promise.resolve(),
}

/** Put the planning of `objective` in the repository `root` belongs to on screen, at `step`. */
async function openPlanningView(
  root: string,
  objective: string,
  step: PlanningStep,
  log: (message: string) => void,
): Promise<PlanningView> {
  const { stage, note, state } = stepWords(step)
  const operation = await startOperation(
    root,
    {
      name: "Planning",
      running: "Planning",
      title: objective,
      note,
      stage,
      request: objective,
      retry: planAgain(objective),
    },
    log,
  )
  if (state !== "working") {
    operation.doing({ state })
  }
  return {
    stopped: operation.stopped,
    step: (next) => {
      operation.doing(stepWords(next))
    },
    batch: (record) => {
      operation.about({
        branch: record.branch,
        plans: record.plans.map((plan) => plan.slug),
        retry: repairOf(record),
      })
    },
    note: (text) => operation.log(text),
    role: roleRows(operation),
    end: (close) => {
      if (close === undefined || operation.stopped.aborted) {
        return operation.settle()
      }
      return operation.settle(closeOutcome(close, objective))
    },
  }
}

export type { PlanningClose, PlanningRoleRow, PlanningStep, PlanningView }
export { NO_PLANNING_VIEW, openPlanningView }
