/** One planning role session: spawn and bind it to its checkout, prompt it, correct a malformed review reply and settle the session. */
import { excerpt } from "./excerpt.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { finishTrackedSession, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { planningPermissions } from "./planningFiles.ts"
import { assertReviewEvidence, reviewFormatIssue } from "./planningReviewFormat.ts"
import { type PlanningBinding, type PlanningState, planningRegistry } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { planningRoleApi } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"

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

/** One format-correction turn in the role's own session. */
function correctionTurn(
  api: SessionApi,
  id: string,
  run: PlanningRun,
  prompt: string,
): Promise<string> {
  return promptAndExtract(api, id, prompt, {
    retries: run.config.agentRetries,
    backoffMs: run.config.agentRetryBackoffMs,
    signal: run.controller.signal,
  })
}

async function correctReview(
  api: SessionApi,
  id: string,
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
    api,
    id,
    run,
    `Format correction only, not another audit: ${issue}\nReturn exactly one JSON object with a findings array, bare or in one JSON code fence; each finding has severity medium/high/critical, an assigned plan slug, and a nonempty message. Assigned plans: ${JSON.stringify(review.plans.map((plan) => plan.slug))}. Preserve the decision and ALL existing findings and evidence from your preceding review; do not drop findings, change their severity, select a convenient competing payload, inspect files, call tools, edit, delegate, or repeat the audit. If you cannot faithfully express the same review, report that blocker rather than claiming acceptance. Empty findings means acceptance only when your original review found no blocking issue.`,
  )
  await review.assertUnchanged()
  const remaining = reviewFormatIssue(corrected, review.plans)
  if (remaining) {
    throw new Error(`planning review format correction failed in ${id}: ${remaining}`)
  }
  assertReviewEvidence(reply, corrected, review.plans)
  return corrected
}

async function role(
  state: PlanningState,
  parent: string,
  run: PlanningRun,
  options: PlanningRole,
): Promise<string> {
  const {
    title,
    prompt,
    plan,
    files = [],
    reviewerModel = false,
    directory = run.record.directory,
    forwardAttachments = false,
  } = options
  const release = await run.pool.acquire(run.controller.signal)
  const binding: PlanningBinding = { run, plan, release, nested: 0, packets: new Set() }
  const api = planningRoleApi(state.api, parent)
  let id: string | undefined
  try {
    let choice5: "architect" | "reviewer"
    if (reviewerModel) {
      choice5 = "reviewer"
    } else {
      choice5 = "architect"
    }
    id = await spawnTrackedSession(
      { api, ...state.tracking },
      {
        [PARENT_ID_KEY]: parent,
        title,
        directory,
        model: run.models[choice5],
        // Only plan owners carry `plan`; packet authors and reviewers never delegate.
        permissions: planningPermissions(directory, files, Boolean(plan)),
      },
    )
    state.bindings.set(id, binding)
    planningRegistry().owners.set(id, state.owner)
    let choice6:
      | Partial<Readonly<Record<"files" | "skills" | "agents", readonly object[]>>>
      | undefined
    if (forwardAttachments) {
      choice6 = run.attachments
    } else {
      choice6 = undefined
    }
    const reply = await promptAndExtract(api, id, prompt, {
      attachments: choice6,
      retries: run.config.agentRetries,
      backoffMs: run.config.agentRetryBackoffMs,
      signal: run.controller.signal,
    })
    if (options.review) {
      return await correctReview(api, id, run, { review: options.review, reply })
    }
    if (options.correctReply) {
      const session = id
      return await options.correctReply(reply, (text) => correctionTurn(api, session, run, text))
    }
    return reply
  } catch (error) {
    run.controller.abort(error)
    throw error
  } finally {
    if (id) {
      await finish(state, { api, parent, id, binding })
    } else {
      binding.finished = true
      binding.release?.()
    }
  }
}

async function finish(
  state: PlanningState,
  request: { api: SessionApi; parent: string; id: string; binding: PlanningBinding },
): Promise<void> {
  const { api, parent, id, binding } = request
  try {
    await finishTrackedSession({ api, ...state.tracking }, parent, id)
  } catch (error) {
    binding.run.controller.abort(error)
    throw error
  } finally {
    state.bindings.delete(id)
    planningRegistry().owners.delete(id)
    binding.finished = true
    binding.release?.()
  }
}

export { replyExcerpt, role }
