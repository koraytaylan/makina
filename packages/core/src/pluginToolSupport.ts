/** The activity heartbeat and result framing every model-facing tool shares. */
import { errorMessage } from "./errorMessage.ts"
import { journalFailure } from "./journal.ts"
import { toolResult } from "./permissions.ts"
import type { ToolExecution } from "./pluginContract.ts"
import { startActivityHeartbeat } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"

/** Keep a long tool call observable without changing its result or host authority. */
function withActivity<T>(options: {
  api: SessionApi
  execution: ToolExecution
  text: string
  notify: boolean
  work: () => Promise<T>
}): Promise<T> {
  const { api, execution, text, notify, work } = options
  const stop = startActivityHeartbeat(api, execution.sessionID, text, {
    progress: execution.progress,
    notify,
  })
  return work().finally(stop)
}

/**
 * Run a tool's work and frame it as `{ ok: true, [key]: result }`, or as
 * `{ ok: false, error }` when the work throws, so a failure reaches the model
 * as a tool result rather than an exception.
 */
async function guardedToolResult(
  key: string,
  run: () => Promise<unknown>,
): Promise<{ content: string }> {
  try {
    return toolResult({ ok: true, [key]: await run() })
  } catch (error) {
    journalFailure("tool", error, { key })
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

export { guardedToolResult, withActivity }
