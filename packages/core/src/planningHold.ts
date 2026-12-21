/**
 * The hold one piece of work takes on a planning batch while it changes it or lands it: a repair
 * from its admission to its end, an approval for as long as it proves and lands. One holder at a
 * time in a repository, whatever checkout or chat it runs in; a holder whose process died is reaped
 * by the next one.
 */
import { type ControlKind, liveControls, startControl } from "./backgroundControl.ts"
import { STOP_PLAN_COMMAND_TEXT } from "./commandText.ts"
import { asRefusal, errorCode } from "./errorMessage.ts"
import { sha256Hex } from "./sha256.ts"

/** The hold has no stop of its own: the work that holds it is stopped, and then releases it. */
const PLANNING_HOLD: ControlKind = {
  directory: "planning-holds",
  stopReason: "the planning batch's hold was stopped",
  finished: "the planning batch's hold was already released",
}

/** Hex characters of a branch's digest, the hold's lock name. */
const TOKEN_CHARACTERS = 32

/** What holds a batch, as the refusal of another holder says it. */
type PlanningHolder = "repair" | "approval"

const HELD: Readonly<Record<PlanningHolder, string>> = {
  repair: `is under repair; wait for it to end, or stop it with /${STOP_PLAN_COMMAND_TEXT.name}`,
  approval: "is being approved; wait for the approval to end",
}

/** The batch is held by other work, so this work is refused and changed nothing. */
class PlanningBatchHeldError extends Error {}

/**
 * Hold `branch` for `holder` until the answer's `release`.
 * @throws {PlanningBatchHeldError} When other work holds it, naming what does.
 */
async function holdPlanningBatch(
  root: string,
  branch: string,
  holder: PlanningHolder,
): Promise<{ release: () => Promise<void> }> {
  const token = sha256Hex(branch).slice(0, TOKEN_CHARACTERS)
  // A look reaps the hold of a process that died.
  await liveControls(PLANNING_HOLD, root)
  try {
    const control = await startControl(PLANNING_HOLD, root, new AbortController().signal, {
      label: holder,
      token,
    })
    return { release: control.dispose }
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error
    }
    const held = (await liveControls(PLANNING_HOLD, root)).find((entry) => entry.token === token)
    let other: PlanningHolder = "repair"
    if (held?.label === "approval") {
      other = "approval"
    }
    throw new PlanningBatchHeldError(asRefusal(`${branch} ${HELD[other]}`), { cause: error })
  }
}

export type { PlanningHolder }
export { holdPlanningBatch, PlanningBatchHeldError }
