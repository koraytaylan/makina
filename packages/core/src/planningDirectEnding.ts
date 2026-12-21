/** How a host-driven planning ended: the outcome its caller reads and the report its conversation receives. */
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { draftRepairReference } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { shellQuote } from "./execution.ts"
import { planningCause } from "./planningFindings.ts"
import type { PlanningClose } from "./planningOperation.ts"
import type { PlanningQuestion } from "./planningQuestion.ts"
import { PLANNING_RECORD_EXTENSION } from "./planningRecordRead.ts"
import type { PlanningRecord } from "./planningTypes.ts"

/**
 * How one host-driven planning ended. Only `ready` leaves a reviewed branch to approve; `stopped`
 * means its signal aborted, never a failure of the goal; a `branch` on `stopped` or `failed` names
 * the unreviewed batch it left behind. `cause` is the text the conversation's report states.
 */
type DirectPlanningOutcome =
  | { readonly kind: "ready"; readonly branch: string; readonly summary: string }
  | { readonly kind: "declined"; readonly cause: string }
  | { readonly kind: "cancelled"; readonly cause: string }
  | { readonly kind: "stopped"; readonly cause: string; readonly branch?: string }
  | { readonly kind: "failed"; readonly cause: string; readonly branch?: string }

/** An outcome with the one report its conversation receives, and what stays on screen of it. */
interface PlanningEnding {
  readonly outcome: DirectPlanningOutcome
  readonly report: string
  /** Absent for a ready branch, which its approval shows. */
  readonly close?: PlanningClose
}

function readyEnding(branch: string, summary: string): PlanningEnding {
  return { outcome: { kind: "ready", branch, summary }, report: summary }
}

function declinedEnding(reason: string): PlanningEnding {
  return {
    outcome: { kind: "declined", cause: reason },
    report: `Planning declined: ${reason}`,
    close: { kind: "rejected", reason },
  }
}

function recommendedOption(question: PlanningQuestion): string | undefined {
  return question.options[question.recommended]
}

function cancelledEnding(decisions: readonly PlanningQuestion[]): PlanningEnding {
  const listed = decisions
    .map(
      (decision) =>
        `- ${decision.question} (options: ${decision.options.join(" | ")}; recommended: ${recommendedOption(decision)})`,
    )
    .join("\n")
  const cause = `${decisions.length} decision(s) unanswered, so no planning branch was created.\n${listed}`
  return {
    outcome: { kind: "cancelled", cause },
    report: `Planning cancelled: ${cause}`,
    close: { kind: "unanswered", questions: decisions.map((decision) => decision.question) },
  }
}

/**
 * What a planning that ended after creating its branch leaves behind and the two ways out. The batch
 * is kept, as on every host: its commits are repairable work and only an explicit choice drops them.
 * Stated before the cause, whose length a transcript may cut.
 */
function retainedBatchNotice(record: PlanningRecord): string {
  const { branch, directory, root, plans } = record
  const repository = `git -C ${shellQuote(root)}`
  const recordFile = `${directory}${PLANNING_RECORD_EXTENSION}`
  return [
    `Planning left batch ${branch} unreviewed: it cannot be approved until repaired, and a new plan of the same goal takes the next free numbers beside it.`,
    `Remains: branch ${branch}, checkout ${directory}, record ${recordFile}, reserved plans ${plans.map((plan) => plan.slug).join(", ")}.`,
    `To continue it: /${REPAIR_COMMAND_NAME} ${draftRepairReference(record)}`,
    `To discard it: ${repository} worktree remove --force ${shellQuote(directory)} && ${repository} branch -D ${shellQuote(branch)} && rm -f ${shellQuote(recordFile)}`,
  ].join("\n")
}

/**
 * A planning that threw: stopped when `signal` aborted, failed otherwise. With `retained`, the
 * batch it created is named first, then the cause.
 */
function failureEnding(
  error: unknown,
  signal: AbortSignal,
  retained?: PlanningRecord,
): PlanningEnding {
  let outcome: DirectPlanningOutcome
  let report: string
  let kind: "failed" | "interrupted" = "failed"
  let thrown = error
  if (signal.aborted) {
    kind = "interrupted"
    thrown = signal.reason
    const cause = errorMessage(signal.reason)
    outcome = { kind: "stopped", cause, ...(retained && { branch: retained.branch }) }
    report = `Planning stopped before a planning branch was ready: ${cause}`
  } else {
    const cause = errorMessage(error)
    outcome = { kind: "failed", cause, ...(retained && { branch: retained.branch }) }
    report = `Planning failed: ${cause}`
  }
  if (retained) {
    report = `${retainedBatchNotice(retained)}\n${report}`
  }
  const close: PlanningClose = {
    kind,
    cause: planningCause(thrown),
    ...(retained && { record: retained }),
  }
  return { outcome, report, close }
}

export type { DirectPlanningOutcome, PlanningEnding }
export { cancelledEnding, declinedEnding, failureEnding, readyEnding, recommendedOption }
