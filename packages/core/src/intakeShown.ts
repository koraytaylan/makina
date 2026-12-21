/**
 * An intake step on the Now view, from before it saves or says anything until it ends: without it an
 * item being claimed or closed reads as one whose reading was interrupted, or as implemented and left
 * open. A reading in the step shows its own card, which the view draws instead. Reporting never
 * changes the step.
 */
import { errorMessage } from "./errorMessage.ts"
import type { IntakeContext } from "./intakeContext.ts"
import { type Operation, startOperation } from "./operation.ts"
import { INTAKE_OPERATION } from "./operationShape.ts"

/** The item an intake step works on, and how the view names the step. */
interface IntakeStepShown {
  readonly item: { readonly key: string; readonly title: string }
  readonly running: string
  readonly note: string
  readonly stage: "read" | "approve" | "closed"
  /** The item's planning branch, whose approval block the step takes over. */
  readonly branch?: string
}

async function openShown(
  { root, log }: IntakeContext,
  { item, running, note, stage, branch }: IntakeStepShown,
): Promise<Operation | undefined> {
  try {
    return await startOperation(
      root,
      {
        name: INTAKE_OPERATION,
        running,
        title: item.title,
        note,
        stage,
        item: item.key,
        keeps: false,
        // The watch's own stop ends the step, and the view offers that one.
        stoppable: false,
        ...(branch !== undefined && { branch }),
      },
      log,
    )
  } catch (error) {
    log(`could not show the intake of item ${item.key}: ${errorMessage(error)}`)
    return undefined
  }
}

/** Run `work` with `step` on the view. */
async function shownIntake<Value>(
  context: IntakeContext,
  step: IntakeStepShown,
  work: () => Promise<Value>,
): Promise<Value> {
  const operation = await openShown(context, step)
  try {
    return await work()
  } finally {
    await operation?.settle()
  }
}

export { shownIntake }
