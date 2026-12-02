import { PARENT_ID_KEY } from "./externalKeys.ts"
import { finishAfterTurn, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { integrationChecks } from "./planChecks.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { SpawnOptions } from "./sessions.ts"

/**
 * Per-call bound on fresh-session replacements inside one sequential scope: an
 * integration fixer batch, a plan-amendment architect or an integration review
 * scope. The counter is local to that call, resets on every call and resume and
 * is never checkpointed; it sits inside the integration `sessionRecoveries`
 * budget ({@link MAX_ROLE_SESSION_RECOVERIES}), which bounds how many
 * consecutive times a lost session may restart the whole integration step
 * within one invocation. Fixer
 * and amendment scopes restart locally on a lost or silent session; a review
 * scope restarts locally only on no reply, and a lost review session falls
 * through to that round-level recovery.
 */
const MAX_SCOPE_SESSION_RESTARTS = 3

/**
 * One integration-architect scope (a review scope, a fixer batch or a plan
 * amendment) and what each caller owns: the cancelling `signal`, the session
 * `title`, checkout `directory`, `permissions` and pinned `model`, the `turn`
 * prompted in each fresh session, the `onSuccess` judgment of a finished turn,
 * which failures are `restartable`, the `restartLog` line, an optional
 * `onTerminal` mapping of the error that ends the scope, and an optional
 * `beforeRestart` step run before a replacement session is spawned.
 */
interface ArchitectScope<T, R> {
  signal: AbortSignal | undefined
  title: string
  directory: string
  /** Trees outside `directory` the architect reads, never writes (see SpawnOptions). */
  readable?: readonly string[]
  permissions: SpawnOptions["permissions"]
  model: string
  turn: (sessionId: string) => Promise<T>
  onSuccess: (value: T) => Promise<R>
  restartable: (error: unknown) => boolean
  restartLog: (error: unknown, attempt: number) => string
  onTerminal?: (error: unknown) => Promise<unknown>
  beforeRestart?: () => Promise<void>
}

/**
 * Run one integration-architect scope in fresh build sessions with the plan's
 * integration checks and unrestricted verification, restarting it locally at
 * most {@link MAX_SCOPE_SESSION_RESTARTS} times. Ordering is the safety
 * contract: a stop (aborted signal or persisted kill-switch marker) observed
 * before a (replacement) session exists never spawns one, and every session is
 * finished and unregistered before its outcome is judged, so a shell-capable
 * architect can no longer mutate the checkout while `onSuccess` inspects it; an
 * unconfirmed finish fails the scope, still naming the turn's own failure.
 */
function runArchitectScope<T, R>(deps: FactoryDeps, scope: ArchitectScope<T, R>): Promise<R> {
  const { invokingSessionID } = deps
  return repeatSequentially(async (attempt) => {
    scope.signal?.throwIfAborted()
    if (await runStopRequested(deps)) {
      throw new IntegrationReviewStoppedError()
    }
    const sessionId = await spawnTrackedSession(deps, {
      [PARENT_ID_KEY]: invokingSessionID,
      title: scope.title,
      directory: scope.directory,
      readable: scope.readable,
      permissions: scope.permissions,
      model: scope.model,
      verification: integrationChecks(deps.plan, deps.config),
      unrestrictedVerification: true,
    })
    const outcome = await settled(scope.turn(sessionId))
    await finishAfterTurn(deps, invokingSessionID, sessionId, outcome)
    if (!("error" in outcome)) {
      return scope.onSuccess(outcome.value)
    }
    const { error } = outcome
    if (!scope.restartable(error) || attempt >= MAX_SCOPE_SESSION_RESTARTS) {
      let choice2: unknown
      if (scope.onTerminal) {
        choice2 = await scope.onTerminal(error)
      } else {
        choice2 = error
      }
      throw choice2
    }
    deps.log(scope.restartLog(error, attempt))
    await scope.beforeRestart?.()
    return REPEAT
  })
}

export { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope }
