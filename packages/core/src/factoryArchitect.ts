import type { SpawnedAgent } from "./cardRoleSessions.ts"
import { errorMessage } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { finishAfterTurn, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { integrationChecks } from "./planChecks.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { SpawnOptions } from "./sessions.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

/**
 * Per-call bound on fresh-session replacements inside one sequential scope: a
 * correction architect, a correction reviewer or a plan-amendment architect.
 * The counter is local to that call, resets on every call and resume and is
 * never checkpointed. Each is replaced after a session failure a fresh session
 * recovers from (a session lost, silent, cut off from its provider or refused
 * for want of credit); a correction reviewer also after a reply that is no
 * verdict.
 */
const MAX_SCOPE_SESSION_RESTARTS = 3

/**
 * One integration-architect scope (a reviewed correction's architect or a plan
 * amendment's) and what each caller owns: the cancelling `signal`, the session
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
  /** How each session of the scope shows as an agent of its card; absent shows none. */
  agent?: SpawnedAgent
}

/** The note of one attempt's session: the scope's own, and that a fresh architect replaced a lost one. */
function attemptAgent(agent: SpawnedAgent | undefined, attempt: number): SpawnedAgent | undefined {
  if (agent === undefined || attempt === 0) {
    return agent
  }
  const note = [agent.note, `fresh architect ${attempt + 1}`].filter((part) => part !== undefined)
  return { ...agent, note: note.join(" · ") }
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
    const sessionId = await spawnTrackedSession(
      deps,
      {
        [PARENT_ID_KEY]: invokingSessionID,
        title: scope.title,
        directory: scope.directory,
        readable: scope.readable,
        permissions: scope.permissions,
        model: scope.model,
        verification: integrationChecks(deps.plan, deps.config),
        unrestrictedVerification: true,
        // The scope's own signal, which its turn is bound to: a stop ends the spawn before a session exists.
        signal: scope.signal,
      },
      attemptAgent(scope.agent, attempt),
    )
    const outcome = await settled(scope.turn(sessionId))
    try {
      await finishAfterTurn(deps, invokingSessionID, sessionId, outcome)
    } catch (finishError) {
      throw new UnrestoredCheckoutError(
        `architect session stop could not be confirmed: ${errorMessage(finishError)}`,
        { cause: finishError },
      )
    }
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
