/**
 * The wait for the main session's model before a saved run resumes. A role that inherits the main chat's
 * model cannot start without it, and at a load the engine has it only once the mod posts it, moments
 * later. The wait is bounded: past it the resume goes ahead and refuses in its own words.
 */

import { abortableDelay } from "@makina/core/pluginLifetime.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import type { MainSessionFacts } from "./roleContract.ts"
import { recordRunEvent } from "./runEvents.ts"

/** How long a load waits for the mod's first post of the model. */
const MAIN_MODEL_WAIT_MS = 15_000
const MAIN_MODEL_POLL_MS = 50

/** Resolves once the main session's model is known, the bound passes, or `signal` ends the wait. */
function waitForMainModel(
  facts: () => MainSessionFacts,
  signal: AbortSignal,
  waitMs: number = MAIN_MODEL_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + waitMs
  recordRunEvent("Waiting for the main chat's model before the resumed run starts.")
  return repeatSequentially<undefined>(async () => {
    if (facts().model !== undefined || signal.aborted || Date.now() >= deadline) {
      return
    }
    await abortableDelay(MAIN_MODEL_POLL_MS, signal)
    return REPEAT
  })
}

export { waitForMainModel }
