/**
 * What roles wait for before their agents run, on the Now view: a session a person stopped, which
 * only their next message lifts, and a full host, which frees a slot by itself. However many roles
 * wait for the same thing, the view shows it once, until the last of them stops waiting.
 */

import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { type Operation, startOperation } from "@makina/core/operation.ts"
import type { OperationStart } from "@makina/core/operationCards.ts"

/** One wait on the view and how many roles are in it. */
interface Shown {
  holders: number
  readonly operation: Promise<Operation | undefined>
}

/** The waits one engine's roles are in, by what they wait for. */
type RoleWaits = Map<string, Shown>

/** What one wait is called, and the operation that shows it. */
interface RoleWait {
  readonly key: string
  readonly start: OperationStart
}

async function open(root: string, { start }: RoleWait): Promise<Operation | undefined> {
  try {
    return await startOperation(root, start, appendDiagnostic)
  } catch (error) {
    appendDiagnostic(`could not show a role's wait: ${errorMessage(error)}`)
    return undefined
  }
}

/**
 * Show `wait` on the view of the checkout `root`, shared with every role already in it; the returned
 * function leaves the wait, and the last to leave takes it off the view.
 */
function joinWait(waits: RoleWaits, root: string, wait: RoleWait): () => Promise<void> {
  let shown = waits.get(wait.key)
  if (shown === undefined) {
    shown = { holders: 0, operation: open(root, wait) }
    waits.set(wait.key, shown)
  }
  shown.holders += 1
  const joined = shown
  let left = false
  return async () => {
    if (left) {
      return
    }
    left = true
    joined.holders -= 1
    if (joined.holders === 0) {
      waits.delete(wait.key)
      await (await joined.operation)?.settle()
    }
  }
}

export type { RoleWait, RoleWaits }
export { joinWait }
