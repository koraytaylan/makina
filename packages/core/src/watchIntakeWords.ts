/** What the watch says of one intake step, in words that name its item as the caller does. */

import { APPROVE_COMMAND_NAME } from "./commandText.ts"
import type { IntakeStep } from "./intakeTypes.ts"

/** A step of intake that changed something. */
type ChangingStep = Extract<IntakeStep, { kind: "planned" | "blocked" | "closed" | "completed" }>

/** A step of intake that waits: for an item's plan to complete, or for a person's approval. */
type WaitingStep = Extract<IntakeStep, { kind: "in-progress" | "awaiting-approval" }>

/** The cause an approval in code was refused for, as a sentence ending a notice; nothing when there was none. */
function refusalSuffix(cause: string | undefined): string {
  if (cause === undefined) {
    return ""
  }
  return ` Approval in code was refused: ${cause}.`
}

/** What one intake step that changed something did, in words that name its item as `name`. */
function intakeDid(step: ChangingStep, name: string): string {
  switch (step.kind) {
    case "planned":
      return `read and approved ${name}`
    case "blocked":
      return `recorded ${name} as blocked`
    case "completed":
      return `completed ${name} without a tracker transition${step.warning ?? ""}`
    default:
      return `closed ${name}${step.warning ?? ""}`
  }
}

/** Why an intake step waits, in words that name its item as `name`. */
function intakeWait(step: WaitingStep, name: string): string {
  if (step.kind === "awaiting-approval") {
    if (step.cause !== undefined) {
      return `waiting to retry approval of ${step.branch}, read from ${name}`
    }
    return `waiting for a person to approve ${name} with /${APPROVE_COMMAND_NAME} ${step.branch}`
  }
  if (step.cause !== undefined) {
    return `waiting to retry closing ${name}`
  }
  return `waiting for the plans of ${name} (${step.plans.join(", ")}) to complete`
}

export type { ChangingStep, WaitingStep }
export { intakeDid, intakeWait, refusalSuffix }
