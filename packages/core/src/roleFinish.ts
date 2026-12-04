/** Role child completion: confirmed interruption, environment disposal and the finished milestone. */

import { CHILD_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { journalEvent } from "./journal.ts"
import { disposeRoleEnvironment } from "./roleEnvironment.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { describeHostError, isSessionLostError } from "./sessionFailure.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS, type SessionApi } from "./sessions.ts"
import { TransientError } from "./transientError.ts"

/** Stop a child and retain its inspectable transcript before announcing its completion. */
async function finishRoleSession(
  api: SessionApi,
  parentId: string,
  sessionId: string,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<void> {
  await roleMilestone(
    api,
    parentId,
    "Finishing a role: stopping its work and removing its environment.",
    {
      stage: "finishing",
    },
  )
  journalEvent("role.finish", { sessionId })
  await interruptRole(api, sessionId, timeoutMs)
  await disposeRoleEnvironment(api, sessionId)
  await roleMilestone(api, parentId, "A role finished.", {
    [CHILD_SESSION_ID_KEY]: sessionId,
    stage: "finished",
  })
}

async function interruptRole(api: SessionApi, sessionId: string, timeoutMs: number): Promise<void> {
  const interrupt = api.interrupt?.bind(api)
  if (!interrupt) {
    throw new TransientError(
      "cannot confirm interruption of a role session: host cancellation is unavailable",
    )
  }
  try {
    await boundedHostRequest(
      (signal) => interrupt({ [SESSION_ID_FIELD]: sessionId, resume: false }, { signal }),
      timeoutMs,
    )
  } catch (error) {
    // The session is already gone: there is no turn left to interrupt, and
    // cleanup must not replace the stage outcome with a NotFound failure.
    if (isSessionLostError(error)) {
      return
    }
    throw new TransientError(
      `cannot confirm interruption of a role session: ${describeHostError(error)}`,
      { cause: error },
    )
  }
}

export { finishRoleSession, interruptRole }
