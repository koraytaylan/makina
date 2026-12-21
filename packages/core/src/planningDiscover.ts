/** Discovery of a planning run: its checkout, the disposable discovery session and the operation that serializes planning work. */
import { loadFactoryConfig } from "./config.ts"
import { BRANCH_REF_PREFIX, gitCommonDir, revParse } from "./gitRepository.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { ignoreRejection } from "./noop.ts"
import { assertDiscoveryUnchanged } from "./planningFiles.ts"
import type { PlanningView } from "./planningOperation.ts"
import { PlanningPool } from "./planningPool.ts"
import { discoveryCorrectionPrompt, discoveryPrompt } from "./planningPrompts.ts"
import {
  type DiscoveryOptions,
  declaresRejection,
  parseDiscoveryProposal,
  proposalFormatIssue,
} from "./planningProposal.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import { role } from "./planningRole.ts"
import {
  closeForError,
  closeView,
  forgetRun,
  type PlanningState,
  planningRegistry,
  showWaitingForChat,
  viewFor,
} from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"
import { resolveRoleModels } from "./roleModels.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { sessionCheckoutRoot } from "./sessions.ts"

/** Planning role models: packet authors run on the reviewer model, every other session on the architect model. */
const PLANNING_ROLES = ["architect", "reviewer"] as const

/**
 * Run discovery for a conversation's objective, or return the discovery it already completed.
 * `request.format` asks the discovery architect for the structured proposal instead of prose.
 */
/** How much of a base commit's id a discovery step names. */
const DISPLAYED_OID_CHARACTERS = 12

/** Show one step of planning discovery in the main chat, awaited so it precedes the step. */
function announceDiscovery(state: PlanningState, sessionId: string, step: string): Promise<void> {
  return roleMilestone(state.api, sessionId, `Planning discovery: ${step}.`, { stage: "discover" })
}

async function discover(
  state: PlanningState,
  sessionId: string,
  request: {
    readonly objective: string
    readonly signal: AbortSignal
    /** The planning on screen of a host-driven planning; a model-led one opens or adopts its own. */
    readonly card?: PlanningView
  } & DiscoveryOptions,
): Promise<unknown> {
  const { objective, signal, format, card } = request
  if (!objective.trim()) {
    throw new Error("objective is required")
  }
  const existing = state.runs.get(sessionId)
  if (existing?.operation) {
    throw new Error("planning operation already active in this conversation")
  }
  if (existing?.discovery) {
    return existing.discovery
  }
  if (existing) {
    throw new Error("discovery already completed or active; use its proposed decomposition")
  }
  const root = await sessionCheckoutRoot(state.api, sessionId, signal)
  const repositoryKey = await gitCommonDir(root)
  return await withRepositoryGuard(repositoryKey, async () => {
    // A planning no host drives is the chat model's: its run owns what is on screen of it.
    const view =
      card ?? (await viewFor(state, sessionId, { root, objective, step: { kind: "loading" } }))
    view.step({ kind: "loading" })
    try {
      await announceDiscovery(
        state,
        sessionId,
        "loading the factory settings and resolving the planner models",
      )
      const run = await prepareRun(state, {
        sessionId,
        root,
        repositoryKey,
        signal,
        card: view,
        ...(card === undefined && { ownsCard: true as const }),
      })
      return await discoverRun(state, { sessionId, run, objective, signal, format })
    } catch (error) {
      if (card === undefined) {
        await closeView(state, sessionId, view, closeForError(state, error, undefined, signal))
      }
      throw error
    }
  })
}

/**
 * Hold the repository's planning guard for `work`, so no other planning workflow in the same
 * repository runs meanwhile; a held guard refuses at once.
 * @throws {Error} When another planning workflow holds the repository.
 */
async function withRepositoryGuard<T>(repositoryKey: string, work: () => Promise<T>): Promise<T> {
  const { activeRepositories } = planningRegistry()
  if (activeRepositories.has(repositoryKey)) {
    throw new Error("another planning workflow is active in this repository")
  }
  activeRepositories.add(repositoryKey)
  try {
    return await work()
  } finally {
    activeRepositories.delete(repositoryKey)
  }
}

/**
 * Load the repository's settings, pin the planning role models and register a run for the
 * conversation, which then owns it until {@link releaseRun}.
 */
async function prepareRun(
  state: PlanningState,
  request: {
    sessionId: string
    root: string
    repositoryKey: string
    signal: AbortSignal
    card?: PlanningView
    /** The run of a model-led planning ends `card` with itself. */
    ownsCard?: true
  },
): Promise<PlanningRun> {
  const { sessionId, root, repositoryKey, signal, card, ownsCard } = request
  const config = await loadFactoryConfig(root)
  const models = await resolveRoleModels({
    api: state.api,
    sessionId,
    roles: PLANNING_ROLES,
    overrides: config.models,
    // The injected lookup owns its host-request bound and honours cancellation.
    available: (model) => state.modelExists(model, root, signal),
  })
  const run: PlanningRun = {
    attachments: state.requests.get(sessionId),
    repositoryKey,
    record: {
      root,
      directory: root,
      branch: "",
      baseBranch: config.baseBranch,
      baseOid: await revParse(root, `${BRANCH_REF_PREFIX}${config.baseBranch}`),
      plans: [],
    },
    config,
    models,
    pool: new PlanningPool(config.concurrency),
    packetFiles: new Set(),
    controller: new AbortController(),
  }
  signal.throwIfAborted()
  // A person's stop that arrived during the bounded lookups ends the planning before it has a run.
  card?.stopped.throwIfAborted()
  state.lifetime.signal.throwIfAborted()
  if (card !== undefined) {
    run.card = card
  }
  if (ownsCard) {
    run.ownsCard = true
  }
  state.runs.set(sessionId, run)
  planningRegistry().owners.set(sessionId, state.owner)
  return run
}

function discoveryIssue(reply: string, forbidDecisions: boolean): string | undefined {
  const issue = proposalFormatIssue(reply)
  if (issue !== undefined) {
    return issue
  }
  if (!forbidDecisions) {
    return undefined
  }
  const proposal = parseDiscoveryProposal(reply)
  if (proposal.kind === "proposal" && proposal.decisions.length > 0) {
    return 'revision after user decisions must set "decisions" to [] and ask no further decisions'
  }
  return undefined
}

/**
 * A structured discovery reply after at most one format correction in its own session. A corrected
 * reply that is still invalid fails closed at the caller's parse.
 * @throws {Error} When the correction turned a rejection into anything else.
 */
async function correctedDiscoveryReply(
  reply: string,
  ask: (prompt: string) => Promise<string>,
  forbidDecisions = false,
): Promise<string> {
  const issue = discoveryIssue(reply, forbidDecisions)
  if (!issue) {
    return reply
  }
  const corrected = await ask(discoveryCorrectionPrompt(issue))
  if (declaresRejection(reply) && !declaresRejection(corrected)) {
    throw new Error("planning discovery format correction discarded a rejection")
  }
  return corrected
}

/** Run the discovery architect in a disposable checkout of the base, then publish its outcome to the chat. */
/**
 * The pending planning batches this discovery reads (approved ones are already published in the base)
 * and the discovery prompt that names them.
 */
async function pendingDiscoveryPrompt(
  root: string,
  objective: string,
  format: DiscoveryOptions["format"],
) {
  // Approved batches are already published in the base this discovery reads.
  const pending = (await listPlanningRecords(root)).filter((record) => !record.approvedOid)
  const prompt = discoveryPrompt(
    objective,
    pending.map((record) => ({ branch: record.branch, plans: record.plans })),
    {
      format,
      unreviewed: pending.filter((record) => !record.readyOid).map((record) => record.branch),
    },
  )
  return { pending, prompt }
}

async function runDiscovery(
  state: PlanningState,
  request: { sessionId: string; run: PlanningRun; objective: string } & DiscoveryOptions,
): Promise<{ discovery: string; next: string }> {
  const { sessionId, run, objective, format, forbidDecisions = false } = request
  const { root } = run.record
  await announceDiscovery(
    state,
    sessionId,
    `reading the pending planning batches and creating a disposable checkout of ${run.record.baseOid.slice(0, DISPLAYED_OID_CHARACTERS)}`,
  )
  const { prompt } = await pendingDiscoveryPrompt(root, objective, format)
  let correctReply:
    | ((reply: string, ask: (prompt: string) => Promise<string>) => Promise<string>)
    | undefined
  if (format === "structured") {
    correctReply = (reply, ask) => correctedDiscoveryReply(reply, ask, forbidDecisions)
  }
  // Discover against the base commit the plans target, in a disposable checkout:
  // the user's live edits are neither read nor mistaken for a discovery mutation.
  const discovery = await isolatedCheckout(
    root,
    run.record.baseOid,
    async (directory) => {
      const reply = await role(state, sessionId, run, {
        title: "Architect: planning discovery",
        prompt,
        directory,
        forwardAttachments: true,
        correctReply,
      })
      await assertDiscoveryUnchanged(directory, run.record.baseOid)
      return reply
    },
    {
      scope: "planning discovery",
      onCleanupFailure: logCheckoutCleanup("planning discovery", state.log),
    },
  )
  const result = {
    discovery,
    next: "Ask only for material choices; otherwise call action=author with the proposed plans.",
  }
  run.discovery = result
  // The host itself reads a structured proposal, so only its completion is shown.
  if (format === "structured") {
    await roleMilestone(state.api, sessionId, "Planning discovery completed.", {
      action: "planning-discovery",
    })
    return result
  }
  // An outer tool wrapper (Code Mode) cannot see a tool value the caller does not
  // return, so publish the
  // host-owned outcome independently of the outer tool result. A dropped return
  // must not turn a completed discovery into a reported factory failure.
  await roleMilestone(
    state.api,
    sessionId,
    `Planning discovery completed. Host-published discovery outcome (use this if the tool result was lost or null; do not report a factory failure):\n${discovery}`,
    { action: "planning-discovery" },
  )
  return result
}

async function discoverRun(
  state: PlanningState,
  request: {
    sessionId: string
    run: PlanningRun
    objective: string
    signal: AbortSignal
  } & DiscoveryOptions,
): Promise<unknown> {
  const { sessionId, run, objective, signal, format } = request
  try {
    const discovered = await operation(run, signal, () => {
      run.card?.step({ kind: "discovering" })
      return runDiscovery(state, { sessionId, run, objective, format })
    })
    showWaitingForChat(run)
    return discovered
  } catch (error) {
    ignoreRejection(forgetRun(state, sessionId, closeForError(state, error, undefined, signal)))
    // A begin-admitted request keeps routing here, where its attachments live, so a
    // retried discovery forwards them; a tool-only discovery leaves no stale owner.
    if (
      !state.requests.has(sessionId) &&
      planningRegistry().owners.get(sessionId) === state.owner
    ) {
      planningRegistry().owners.delete(sessionId)
    }
    throw error
  }
}

/**
 * Release the conversation's run once its work ended without a retained batch; a run that
 * replaced this one is left alone, and so is an owner registration a begun request still needs.
 */
function releaseRun(state: PlanningState, sessionId: string, run: PlanningRun): void {
  if (state.runs.get(sessionId) !== run) {
    return
  }
  ignoreRejection(forgetRun(state, sessionId))
  if (!state.requests.has(sessionId) && planningRegistry().owners.get(sessionId) === state.owner) {
    planningRegistry().owners.delete(sessionId)
  }
}

async function operation<T>(
  run: PlanningRun,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  // A person's stop of the planning aborts its work as the caller's signal does.
  let stops = signal
  if (run.card) {
    stops = AbortSignal.any([signal, run.card.stopped])
  }
  stops.throwIfAborted()
  run.controller = new AbortController()
  const abort = (): void => run.controller.abort(stops.reason)
  stops.addEventListener("abort", abort, { once: true })
  const running = work()
  run.operation = running
  try {
    return await running
  } catch (error) {
    run.controller.signal.throwIfAborted()
    throw error
  } finally {
    stops.removeEventListener("abort", abort)
    run.operation = undefined
  }
}

export { discover, operation, prepareRun, releaseRun, runDiscovery, withRepositoryGuard }
