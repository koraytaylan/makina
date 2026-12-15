/** One planning role session: spawn and bind it to its checkout, prompt it, correct a malformed review reply and settle the session. */
import { type CheckoutState, checkoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import {
  finishTrackedSession,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  roleSessionLossLabel,
  settled,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { ignoreRejection } from "./noop.ts"
import type { PlanningRoleRow } from "./planningCard.ts"
import { planningPermissions } from "./planningFiles.ts"
import { assertReviewEvidence, reviewFormatIssue } from "./planningReviewFormat.ts"
import { type PlanningBinding, type PlanningState, planningRegistry } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { formatDuration } from "./progress.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { planningRoleApi, roleMilestone } from "./sessionActivity.ts"
import type { PromptOptions, SessionApi } from "./sessions.ts"
import type { TokenTotals } from "./tokenUsage.ts"

// Bound a role reply quoted in an error; head and tail keep its opening and final status line.
const MAX_REPLY_EXCERPT_CHARACTERS = 2000

/**
 * Quote a role reply in a host error without flooding the chat: replies within
 * {@link MAX_REPLY_EXCERPT_CHARACTERS} are unchanged, longer ones keep their head and
 * tail (where the BLOCKED/COMPLETE status line usually is) around an explicit marker.
 */
function replyExcerpt(reply: string): string {
  return excerpt(reply, MAX_REPLY_EXCERPT_CHARACTERS)
}

interface PlanningRole {
  title: string
  prompt: string
  plan?: PlanBrief
  files?: string[]
  reviewerModel?: boolean
  /** Checkout the session works in; defaults to the run's planning checkout. */
  directory?: string
  /** Forward the invoking request's attachments (discovery and plan owners only). */
  forwardAttachments?: boolean
  review?: {
    plans: PlanBrief[]
    assertUnchanged: () => Promise<void>
  }
  /** Judges a structured reply; `ask` is one more turn of this session, for its format correction. */
  correctReply?: (reply: string, ask: (prompt: string) => Promise<string>) => Promise<string>
}

/** Reports a role turn's recovery steps and waits to the chat. */
type TurnReport = (text: string) => void

/** The turn options that route a turn's notices, long waits, and token usage. */
function turnReporting(
  report: TurnReport,
  onUsage?: (tokens: TokenTotals) => void,
): Pick<PromptOptions, "onNotice" | "onWait" | "onUsage"> {
  return {
    onNotice: report,
    onWait: (elapsedMs) => report(`still running after ${formatDuration(elapsedMs)}.`),
    ...(onUsage !== undefined && { onUsage }),
  }
}

/** The role session a correction continues, and the report its turns make. */
interface CorrectionSession {
  readonly api: SessionApi
  readonly id: string
  readonly report: TurnReport
}

/** The chat reporter of one planning role: its recovery steps and long waits, named by its title. */
function roleReport(state: PlanningState, parent: string, title: string): TurnReport {
  return (text) =>
    ignoreRejection(roleMilestone(state.api, parent, `${title}: ${text}`, { stage: "planning" }))
}

/** Restore a write role's checkout before restarting its session; aborts `run` if restoration fails. */
async function restoreWriteCheckout(
  directory: string,
  before: CheckoutState | undefined,
  run: PlanningRun,
  cause: unknown,
): Promise<void> {
  if (
    before === undefined ||
    (await restoreCheckout(directory, before, { allowDetached: before.branch === "" }))
  ) {
    return
  }
  const unrestored = new Error(
    `planning checkout ${directory} could not be restored after session recovery`,
    { cause },
  )
  run.controller.abort(unrestored)
  throw unrestored
}

/** One format-correction turn in the role's own session. */
function correctionTurn(
  session: CorrectionSession,
  run: PlanningRun,
  prompt: string,
): Promise<string> {
  return promptAndExtract(session.api, session.id, prompt, {
    retries: run.config.agentRetries,
    backoffMs: run.config.agentRetryBackoffMs,
    signal: run.controller.signal,
    ...turnReporting(session.report, run.onUsage),
  })
}

async function correctReview(
  session: CorrectionSession,
  run: PlanningRun,
  context: { review: NonNullable<PlanningRole["review"]>; reply: string },
): Promise<string> {
  const { review, reply } = context
  // A well-formed reply returns unchanged: review() asserts the scope snapshot after the
  // role settles, before planningFindings consumes it, so only a correction needs a check.
  const issue = reviewFormatIssue(reply, review.plans)
  if (!issue) {
    return reply
  }
  await review.assertUnchanged()
  const corrected = await correctionTurn(
    session,
    run,
    `Format correction only, not another audit: ${issue}\nReturn exactly one JSON object with a findings array and no other text, bare or in one JSON code fence; each finding has severity medium/high/critical, an assigned plan slug, and a nonempty message. Assigned plans: ${JSON.stringify(review.plans.map((plan) => plan.slug))}. Preserve the decision and ALL existing findings and evidence from your preceding review; do not drop findings, change their severity, select a convenient competing payload, inspect files, call tools, edit, delegate, or repeat the audit. If you cannot faithfully express the same review, report that blocker rather than claiming acceptance. Empty findings means acceptance only when your original review found no blocking issue.`,
  )
  await review.assertUnchanged()
  const remaining = reviewFormatIssue(corrected, review.plans)
  if (remaining) {
    throw new Error(`planning review format correction failed in ${session.id}: ${remaining}`)
  }
  assertReviewEvidence(reply, corrected, review.plans)
  return corrected
}

/**
 * One planning role session, reported to its run's card when the run keeps one: the role's row is
 * queued now, runs once its session exists, and ends done or failed as the role does. Recoverable
 * session losses restart in a fresh session up to {@link MAX_ROLE_SESSION_RECOVERIES} without
 * cancelling sibling roles in the same planning run.
 */
async function role(
  state: PlanningState,
  parent: string,
  run: PlanningRun,
  options: PlanningRole,
): Promise<string> {
  const row = run.card?.role(options.title)
  const directory = options.directory ?? run.record.directory
  const report = roleReport(state, parent, options.title)
  try {
    return await repeatSequentially(async (attempt) => {
      run.controller.signal.throwIfAborted()
      let before: CheckoutState | undefined
      if ((options.files?.length ?? 0) > 0) {
        before = await checkoutState(directory).catch(() => undefined)
      }
      try {
        const reply = await runRole(state, parent, run, { ...options, row, report })
        row?.ended()
        return reply
      } catch (error) {
        if (
          run.controller.signal.aborted ||
          !isRecoverableRoleSession(error) ||
          attempt >= MAX_ROLE_SESSION_RECOVERIES
        ) {
          run.controller.abort(error)
          throw error
        }
        report(
          `session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_ROLE_SESSION_RECOVERIES}); restarting in a fresh session.`,
        )
        await restoreWriteCheckout(directory, before, run, error)
        return REPEAT
      }
    })
  } catch (error) {
    row?.ended(errorMessage(error))
    throw error
  }
}

async function runRole(
  state: PlanningState,
  parent: string,
  run: PlanningRun,
  options: PlanningRole & { row: PlanningRoleRow | undefined; report: TurnReport },
): Promise<string> {
  const { title, prompt, plan, files = [], directory = run.record.directory, report } = options
  const release = await run.pool.acquire(run.controller.signal)
  const binding: PlanningBinding = { run, plan, release, nested: 0, packets: new Set() }
  const api = planningRoleApi(state.api, parent)
  report("Starting.")
  let id: string | undefined
  try {
    const model = (options.reviewerModel && run.models.reviewer) || run.models.architect
    id = await spawnTrackedSession(
      { api, ...state.tracking },
      {
        [PARENT_ID_KEY]: parent,
        title,
        directory,
        model,
        permissions: planningPermissions(directory, files, Boolean(plan)),
        signal: run.controller.signal,
      },
    )
    state.bindings.set(id, binding)
    planningRegistry().owners.set(id, state.owner)
    options.row?.running(model)
    let attachments: PlanningRun["attachments"]
    if (options.forwardAttachments) {
      ;({ attachments } = run)
    }
    const outcome = await settled(roleReply({ api, id, report, prompt, attachments }, run, options))
    const cleanup = await settled(finish(state, { api, parent, id, binding }))
    if ("error" in cleanup) {
      if ("error" in outcome) {
        throw new AggregateError(
          [outcome.error, cleanup.error],
          `${errorMessage(outcome.error)}\nRole cleanup also failed: ${errorMessage(cleanup.error)}`,
        )
      }
      throw cleanup.error
    }
    if ("error" in outcome) {
      throw outcome.error
    }
    return outcome.value
  } catch (error) {
    if (!id) {
      binding.finished = true
      binding.release?.()
    }
    throw error
  }
}

/**
 * Prompts a spawned role session and settles its reply: a review's format
 * correction, a reply correction, or the reply as written.
 */
async function roleReply(
  turn: {
    api: SessionApi
    id: string
    report: (text: string) => void
    prompt: string
    attachments:
      | Partial<Readonly<Record<"files" | "skills" | "agents", readonly object[]>>>
      | undefined
  },
  run: PlanningRun,
  options: PlanningRole,
): Promise<string> {
  const { api, id, report } = turn
  const reply = await promptAndExtract(api, id, turn.prompt, {
    attachments: turn.attachments,
    retries: run.config.agentRetries,
    backoffMs: run.config.agentRetryBackoffMs,
    signal: run.controller.signal,
    ...turnReporting(report, run.onUsage),
  })
  if (options.review) {
    return await correctReview({ api, id, report }, run, { review: options.review, reply })
  }
  if (options.correctReply) {
    return await options.correctReply(reply, (text) =>
      correctionTurn({ api, id, report }, run, text),
    )
  }
  return reply
}

async function finish(
  state: PlanningState,
  request: { api: SessionApi; parent: string; id: string; binding: PlanningBinding },
): Promise<void> {
  const { api, parent, id, binding } = request
  try {
    await finishTrackedSession({ api, ...state.tracking }, parent, id)
  } finally {
    state.bindings.delete(id)
    planningRegistry().owners.delete(id)
    binding.finished = true
    binding.release?.()
  }
}

export { replyExcerpt, role }
