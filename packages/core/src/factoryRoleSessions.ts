import { reportRoleEnd, reportRoleStart, type SpawnedAgent } from "./cardRoleSessions.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { ignoreRejection } from "./noop.ts"
import { formatDuration } from "./progress.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { finishRoleSession } from "./roleFinish.ts"
import { spawnSession } from "./roleSpawn.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { SessionLostError } from "./sessionLostError.ts"
import { SessionNoReplyError } from "./sessionNoReplyError.ts"
import { SessionQuotaError } from "./sessionQuotaError.ts"
import { SessionStallError } from "./sessionStallError.ts"
import type { PromptOptions, SessionApi, SpawnOptions } from "./sessions.ts"
import { SessionTransportError } from "./sessionTransportError.ts"
import { reportTaskNotice } from "./taskStages.ts"
import type { TokenStage, TokenTotals } from "./tokenUsage.ts"
import type { Plan } from "./types.ts"
import { correctionDiscardsRejection } from "./verdictCorrection.ts"

/**
 * Task-level budget of fresh-session restarts for lost or silent role sessions:
 * it accumulates across stages and survives checkpoint
 * resumes (persisted as `transientRetries`), and only an explicit retry of a
 * failed task resets it. A lost host session is not a code failure.
 * A repair its host drives spends the same value per repair driver, in
 * `repairLedger.ts`.
 */
const MAX_ROLE_SESSION_RECOVERIES = 3

/**
 * Prompt retry policy for a role turn: the configured transient retries and
 * backoff, cancelled by exactly the given signal. Callers pass their own signal
 * source (task, run or scope signal) explicitly so stop semantics never change
 * implicitly; an absent signal stays absent.
 */
function roleTurnOptions(
  deps: Pick<FactoryDeps, "config" | "recordTokens"> &
    Partial<
      Pick<
        FactoryDeps,
        "api" | "invokingSessionID" | "root" | "plan" | "drivenTask" | "onTaskStage" | "log"
      >
    >,
  signal: AbortSignal | undefined,
  stage: TokenStage,
): PromptOptions {
  const { recordTokens, api, invokingSessionID } = deps
  let choice: Partial<{ onUsage: (tokens: TokenTotals) => void }>
  if (recordTokens) {
    choice = { onUsage: (tokens) => recordTokens(tokens, stage) }
  } else {
    choice = {}
  }
  // Every recovery step and long wait of a role turn reaches its card and the invoking conversation.
  const report = (text: string): void => {
    reportTaskNotice(deps, text)
    if (api !== undefined && invokingSessionID !== undefined) {
      ignoreRejection(roleMilestone(api, invokingSessionID, text, { stage }))
    }
  }
  return {
    retries: deps.config.agentRetries,
    backoffMs: deps.config.agentRetryBackoffMs,
    signal,
    onNotice: report,
    onWait: (elapsedMs) =>
      report(`${stage} turn still running after ${formatDuration(elapsedMs)}.`),
    ...choice,
  }
}

/** A settled promise's value, or its rejection as data. */
type Settled<T> = { value: T } | { error: unknown }

/**
 * Capture a promise's rejection as data, so a rejected `undefined` still reads
 * as a failure and the caller decides cleanup ordering and error precedence.
 */
async function settled<T>(work: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await work }
  } catch (error) {
    return { error }
  }
}

/** Host states that require a fresh role conversation rather than another turn on the dead one. */
function isRecoverableRoleSession(error: unknown): boolean {
  return (
    error instanceof SessionLostError ||
    error instanceof SessionNoReplyError ||
    error instanceof SessionStallError ||
    error instanceof SessionTransportError ||
    error instanceof SessionQuotaError
  )
}

/**
 * How a recoverable role session was lost, worded for logs and chat milestones:
 * a session that answered without assistant text is distinguished from one the
 * host no longer has.
 */
function roleSessionLossLabel(error: unknown): string {
  if (error instanceof SessionStallError) {
    return "stalled with no activity"
  }
  if (error instanceof SessionTransportError) {
    return "lost its provider connection"
  }
  if (error instanceof SessionQuotaError) {
    return "was refused by the provider for want of credit"
  }
  if (error instanceof SessionNoReplyError) {
    return "produced no assistant reply"
  }
  return "disappeared"
}

/**
 * One review conversation's verdict with its single bounded format correction:
 * prompt `packet` and parse the reply; when it does not parse, prompt
 * `retryPacket` once in the same session and parse that reply. A parsed
 * verdict, from either reply, is passed through `announce`. A correction that
 * reverses the first reply's decision is no verdict, since it may only restate
 * it: `reverses` judges that, and is a review's rule (an ACCEPT the first reply
 * did not itself give) when not given.
 * @returns The announced verdict, or null when neither reply gives one.
 * @throws Any prompt failure unchanged, including {@link SessionNoReplyError}
 *   and {@link SessionLostError}, so the caller keeps its session recovery.
 */
async function promptVerdictWithFormatRetry<T>(
  api: SessionApi,
  sessionId: string,
  turn: {
    packet: string
    retryPacket: string
    options: PromptOptions
    parse: (text: string) => T | null
    announce: (verdict: T) => Promise<T>
    /** Whether the corrected reply reverses the decision of the reply it corrects. */
    reverses?: (original: string, corrected: string) => boolean
    /** Told just before the format correction is prompted. */
    onFormatRetry?: () => void
  },
): Promise<T | null> {
  const { packet, retryPacket, options, parse, announce, onFormatRetry } = turn
  const { reverses = correctionDiscardsRejection } = turn
  const original = await promptAndExtract(api, sessionId, packet, options)
  const first = parse(original)
  if (first !== null) {
    return announce(first)
  }
  onFormatRetry?.()
  const corrected = await promptAndExtract(api, sessionId, retryPacket, options)
  const retried = parse(corrected)
  if (retried === null || reverses(original, corrected)) {
    return null
  }
  return announce(retried)
}

/** The session API and stop-monitor registration that tracked role sessions need. */
type TrackedSessionDeps = Pick<FactoryDeps, "api" | "trackSession" | "untrackSession">

/**
 * Spawn a role session and register it for immediate host interruption on stop. A run's role keeps
 * its current plan's declared toolchains in its shell unless the spawn names its own. A spawn that
 * names its `agent` also shows as a running row on its card, which its finish ends.
 */
async function spawnTrackedSession(
  deps: TrackedSessionDeps & { plan?: Pick<Plan, "toolchains"> & Partial<Pick<Plan, "slug">> } & {
    drivenTask?: string
  },
  options: SpawnOptions,
  agent?: SpawnedAgent,
): Promise<string> {
  const toolchains = options.toolchains ?? deps.plan?.toolchains
  const plan = deps.plan?.slug
  const task = deps.drivenTask
  const id = await spawnSession(deps.api, {
    ...options,
    toolchains,
    ...(plan !== undefined && task !== undefined && { task: { plan, task } }),
  })
  deps.trackSession?.(id)
  reportRoleStart(id, options, agent)
  return id
}

/**
 * Finish a role session after its host turn is cancelled, unregistering it only
 * once the finish is confirmed; an unconfirmed finish stays tracked so a later
 * stop still interrupts a session that may be running. A confirmed finish ends the session's row on
 * its card once, as `outcome` (else the turn `recordRoleTurn` kept) settled; an unconfirmed one
 * leaves it running.
 */
async function finishTrackedSession(
  deps: TrackedSessionDeps,
  parentId: string,
  sessionId: string,
  outcome?: Settled<unknown>,
): Promise<void> {
  await finishRoleSession(deps.api, parentId, sessionId)
  deps.untrackSession?.(sessionId)
  reportRoleEnd(sessionId, outcome)
}

/**
 * Finish and unregister a role session after its turn has already settled,
 * without letting a cleanup failure hide the turn's own cause. A successful
 * finish leaves `outcome` for the caller to judge; a failed finish after a
 * successful turn rethrows the cleanup error unchanged; when both failed, an
 * `AggregateError` names the turn failure first and the cleanup failure second.
 * The aggregate deliberately carries no `cause`, so an unconfirmed finish is
 * never classified as a recoverable session loss through its turn error.
 */
async function finishAfterTurn(
  deps: TrackedSessionDeps,
  parentId: string,
  sessionId: string,
  outcome: Settled<unknown>,
): Promise<void> {
  const cleanup = await settled(finishTrackedSession(deps, parentId, sessionId, outcome))
  if (!("error" in cleanup)) {
    return
  }
  if (!("error" in outcome)) {
    throw cleanup.error
  }
  throw new AggregateError(
    [outcome.error, cleanup.error],
    `${errorMessage(outcome.error)}\nRole cleanup also failed: ${errorMessage(cleanup.error)}`,
  )
}

export type { TrackedSessionDeps }
export {
  finishAfterTurn,
  finishTrackedSession,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
  spawnTrackedSession,
}
