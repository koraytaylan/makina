/**
 * Auto mode on the Now view, for as long as it runs: what it is on, its own stop beside the stop of
 * the plan it runs, and, when it ended with work a person must take up, why.
 */
import { errorMessage } from "./errorMessage.ts"
import { AUTO_MODE_OPERATION, AUTO_MODE_TOKEN, requestModeStop } from "./modeControl.ts"
import { startOperation } from "./operation.ts"
import type { Log } from "./pluginContract.ts"

/** How auto mode ended: the notice the conversation gets, and whether the view keeps it. */
interface AutoEnding {
  readonly notice: string
  /** It left work, or a cause, a person takes up; a stop a person asked for leaves neither. */
  readonly lasting: boolean
}

/** Auto mode on the view. */
interface ShownAutoMode {
  /** Say what it is on. */
  readonly note: (text: string) => void
  /** Take it off the view, leaving why it ended when `ending` lasts. */
  readonly settle: (ending?: AutoEnding) => Promise<void>
}

/**
 * Put auto mode of the checkout `root` on the view, or nothing when it cannot be shown: the view
 * never holds the mode back.
 */
async function showAutoMode(root: string, log: Log): Promise<ShownAutoMode | undefined> {
  try {
    const operation = await startOperation(
      root,
      {
        name: AUTO_MODE_OPERATION,
        running: "Auto mode is on",
        title: "Auto mode",
        note: "It implements the remaining plans, one after another.",
      },
      log,
    )
    operation.stopped.addEventListener(
      "abort",
      () => {
        requestModeStop(root, { kind: "auto", token: AUTO_MODE_TOKEN }).catch((error: unknown) =>
          log(`auto mode could not be stopped from the view: ${errorMessage(error)}`),
        )
      },
      { once: true },
    )
    return {
      note: (note) => operation.doing({ note }),
      settle: (ending) => {
        if (!ending?.lasting) {
          return operation.settle()
        }
        return operation.settle({ state: "action", summary: ending.notice })
      },
    }
  } catch (error) {
    log(`auto mode could not be shown: ${errorMessage(error)}`)
    return undefined
  }
}

export type { AutoEnding, ShownAutoMode }
export { showAutoMode }
