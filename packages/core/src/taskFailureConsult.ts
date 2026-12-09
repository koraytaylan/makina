/** The host's one-shot architect consultation on a developer's failed attempt, held before any takeover. */

import type { TaskCheckpoint } from "./checkpointTypes.ts"
import { correctionDiscardsBlocked, parseConsultVerdict } from "./consultVerdict.ts"
import { errorMessage, isRefusal } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { promptVerdictWithFormatRetry } from "./factoryRoleSessions.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { architectTaskChecks } from "./planChecks.ts"
import { consultationFormatPacket, consultationPacket } from "./promptsConsult.ts"
import type { SpawnOptions } from "./sessions.ts"
import { markCheckoutLeft } from "./taskCheckoutLeft.ts"
import { type ConsultationSite, runReadOnlyConsultation } from "./taskConsultation.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import {
  failureHistoryPacket,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
  taskTurnOptions,
} from "./taskRunState.ts"
import { announceTaskStep, runCardAgentSink } from "./taskStages.ts"
import { enterTaskStage, implementationBrief } from "./taskWorker.ts"
import { TransientError } from "./transientError.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/** What the host's consultation on a failed developer attempt came to. */
type FailureConsultation =
  | { kind: "viable"; direction: string }
  | { kind: "blocked"; reason: string }
  /** No verdict was delivered; the escalation proceeds as if none had been asked for. */
  | { kind: "unavailable" }

/**
 * Consultations that found a viable developer path a task may spend, persisted as `consultations`.
 * Each one buys a fresh developer retry, so the shared `developer_retries` budget bounds them too.
 */
const MAX_CONSULTATIONS = 2

/**
 * Whether the host may still consult before escalating this task's developer failure: the task has
 * consultations left and, once this failure is charged, a developer retry the verdict could buy.
 */
function consultationAvailable({ deps, tstate }: TaskRunContext): boolean {
  return (
    (tstate.consultations ?? 0) < MAX_CONSULTATIONS &&
    (tstate.developerFailureCount ?? 0) + 1 <= deps.config.developerRetries
  )
}

/** The chat step that names a read-only architect consultation before a developer is escalated. */
const CONSULT_STEP =
  "consulting the architect once, read-only, before escalating the developer's failure"

/**
 * The consultation architect's session: read-only in the task's checkout, bound to the signal its
 * turn runs under, so a stop ends the spawn before the host creates a session.
 */
function consultationSpawn({ deps, task, worktree }: TaskRunContext): SpawnOptions {
  return {
    [PARENT_ID_KEY]: deps.invokingSessionID,
    title: `Architect consultation: ${task.file}`,
    directory: worktree,
    permissions: readOnlyArchitectRules(),
    verification: architectTaskChecks(deps.plan, task, deps.config),
    unrestrictedVerification: true,
    model: resolvedRoleModel(deps.config, "architect"),
    signal: deps.taskSignal,
  }
}

/**
 * Ask a fresh read-only architect, in the task's checkout, whether the developer's own account holds
 * a path a developer can still take. The consultation only advises: a stop propagates, a checkout the
 * host can no longer vouch for (it could not restore it, or could not confirm the consultation's
 * session stopped) refuses the task and is marked on the task's checkpoint as left as found, and
 * every other way the consultation can fail to deliver (a failed or lost session, a reply that is no
 * verdict, a restored mutation) is `unavailable`, which leaves the escalation exactly as it would
 * have been without a consultation.
 */
async function consultFailedDeveloper(state: TaskDriveState): Promise<FailureConsultation> {
  const { context } = state
  const { deps, task, tstate, worktree } = context
  const slot: ConsultationSite["slot"] = {}
  deps.log(
    `task ${task.id}: consulting the architect once before escalating the developer's failure`,
  )
  await announceTaskStep(deps, task.id, CONSULT_STEP, "consult")
  try {
    const verdict = await runReadOnlyConsultation(
      { worktree, slot },
      {
        tracked: deps,
        parentId: deps.invokingSessionID,
        spawn: consultationSpawn(context),
        agent: { role: "architect", note: "consultation", sink: runCardAgentSink(deps) },
        turn: (api, id) =>
          promptVerdictWithFormatRetry(api, id, {
            packet: consultationPacket({
              taskId: task.id,
              worktree,
              brief: implementationBrief(context),
              history: failureHistoryPacket(tstate),
            }),
            retryPacket: consultationFormatPacket(),
            options: taskTurnOptions(deps, "consultation", "Failure consultation"),
            parse: parseConsultVerdict,
            reverses: correctionDiscardsBlocked,
            announce: (parsed) => Promise.resolve(parsed),
          }),
      },
    )
    if (verdict === null) {
      return { kind: "unavailable" }
    }
    if (verdict.verdict === "VIABLE") {
      return { kind: "viable", direction: verdict.direction }
    }
    return { kind: "blocked", reason: verdict.reason }
  } catch (error) {
    // A checkout the host could not vouch for is committed by no failure, no stop and no later run.
    if (slot.left !== undefined) {
      await markCheckoutLeft({ root: deps.root, checkpoint: context.checkpoint, tstate }, slot.left)
    }
    await rethrowIfStopping(deps, error)
    if (
      slot.left === undefined &&
      (error instanceof TransientError || isRefusal(errorMessage(error)))
    ) {
      deps.log(
        `task ${task.id}: the architect consultation gave no verdict: ${errorMessage(error)}`,
      )
      return { kind: "unavailable" }
    }
    throw error
  }
}

/** Note the architect's consultation on the failure just recorded, for the next role that reads the history. */
function recordConsultation(tstate: TaskCheckpoint, consultation: string): void {
  const failure = tstate.developerFailures?.at(-1)
  if (failure) {
    failure.consultation = consultation
  }
}

/**
 * A viable consultation buys a fresh developer under the architect's direction, which travels in the
 * failure history. The retry is charged to the shared developer budget, and a consultation to its own,
 * so neither can repeat without end.
 */
async function retryAfterConsultation(
  state: TaskDriveState,
  direction: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate } = context
  recordConsultation(tstate, `Viable developer path: ${direction}`)
  tstate.consultations = (tstate.consultations ?? 0) + 1
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  const decision = `The architect consultation found a viable developer path (consultation ${tstate.consultations}/${MAX_CONSULTATIONS}); fresh developer retry ${tstate.developerFailureCount}/${deps.config.developerRetries} under its direction.`
  deps.log(`task ${context.task.id}: ${decision}`)
  await enterTaskStage(state, "develop")
  return taskProgress(state, `${decision}\n${failureHistoryPacket(tstate)}`)
}

export type { FailureConsultation }
export {
  consultationAvailable,
  consultFailedDeveloper,
  MAX_CONSULTATIONS,
  recordConsultation,
  retryAfterConsultation,
}
