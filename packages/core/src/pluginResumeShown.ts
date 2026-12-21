/**
 * The runs the startup pass is about to resume, on the Now view from before its first wait until
 * each is started or given up: without them a plan that makina resumes by itself reads as waiting
 * for a person. A person can stop one, and one makina gives up on stays with its cause.
 */

import { errorMessage } from "./errorMessage.ts"
import { pathPresent } from "./fsPath.ts"
import { owningCheckoutRoot } from "./gitRepository.ts"
import { type Operation, startOperation } from "./operation.ts"
import type { OperationRetry } from "./operationShape.ts"
import type { Log } from "./pluginContract.ts"

/** One run on the view as it is being resumed. */
interface ShownResume {
  /** Aborted once a person stopped this resume. */
  readonly stopped: AbortSignal
  /** Say what the resume waits for now. */
  readonly waiting: (note: string) => void
  /** Keep why makina did not resume the run; the last cause given is the one shown. */
  readonly gaveUp: (cause: string) => void
  /** Take it off the view, leaving why makina gave up on it when it did. */
  readonly settle: () => Promise<void>
}

/** The action that resumes `slug` by hand. */
function resumeRetry(slug: string): OperationRetry {
  return { kind: "resume", label: "resume it", target: slug }
}

function shownResume(operation: Operation, slug: string): ShownResume {
  let cause: string | undefined
  return {
    stopped: operation.stopped,
    waiting: (note) => operation.doing({ note }),
    gaveUp: (given) => {
      cause = given
    },
    settle: () => {
      // A resume the person stopped needs no word on why it did not happen.
      if (cause === undefined || operation.stopped.aborted) {
        return operation.settle()
      }
      return operation.settle({ state: "failed", cause, retry: resumeRetry(slug) })
    },
  }
}

/**
 * Put the resume of `slug` on the view of the checkout `root`, or nothing when it cannot be shown:
 * the view never holds a resume back.
 */
async function showResume(root: string, slug: string, log: Log): Promise<ShownResume | undefined> {
  try {
    const operation = await startOperation(
      root,
      {
        name: "Resume",
        running: "Resuming",
        title: slug,
        note: "makina resumes this run by itself.",
        plans: [slug],
        yields: true,
        retry: resumeRetry(slug),
      },
      log,
    )
    return shownResume(operation, slug)
  } catch (error) {
    log(`could not show the resume of ${slug}: ${errorMessage(error)}`)
    return undefined
  }
}

/**
 * The checkout that owns the factory state of `directory`, or nothing when it holds none. The
 * startup pass judges and reports a location that cannot be read; here it only shows nothing.
 */
async function shownRoot(directory: string): Promise<string | undefined> {
  if (!(await pathPresent(directory))) {
    return undefined
  }
  return owningCheckoutRoot(directory).catch(() => undefined)
}

export type { ShownResume }
export { shownRoot, showResume }
