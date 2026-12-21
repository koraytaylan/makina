/** Host-driven planning: structured discovery, the user's decisions through a host dialog port, authoring, and the report. */
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { author, readyBranchSummary } from "./planningAuthor.ts"
import {
  cancelledEnding,
  type DirectPlanningOutcome,
  declinedEnding,
  failureEnding,
  type PlanningEnding,
  readyEnding,
  recommendedOption,
} from "./planningDirectEnding.ts"
import {
  discover,
  operation,
  releaseRun,
  runDiscovery,
  withRepositoryGuard,
} from "./planningDiscover.ts"
import { NO_PLANNING_VIEW, type PlanningView } from "./planningOperation.ts"
import {
  type DiscoveryOptions,
  type DiscoveryProposal,
  parseDiscoveryProposal,
} from "./planningProposal.ts"
import type { PlanningQuestion } from "./planningQuestion.ts"
import { closeView, type PlanningState, viewFor } from "./planningState.ts"
import type { PlanBrief, PlanningRun } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"
import { notifier } from "./sessionActivity.ts"
import { sessionCheckoutRoot } from "./sessions.ts"

/** Longest answer, in characters, folded into a plan objective; a longer free-text answer is excerpted. */
const MAX_PLANNING_ANSWER_CHARACTERS = 500

const STRUCTURED: DiscoveryOptions = { format: "structured" }

/**
 * Asks the user the questions, in order, and resolves with one answer per question, or undefined
 * when they were dismissed or cannot be asked. It must settle once `signal` aborts.
 */
type PlanningAsk = (
  questions: readonly PlanningQuestion[],
  signal: AbortSignal,
) => Promise<readonly string[] | undefined>

/** Where one conversation's host-driven planning stands, for a progress view. */
type DirectPlanningPhase =
  | { readonly phase: "discovering" }
  | { readonly phase: "deciding" }
  | { readonly phase: "authoring"; readonly plans: number }
  | { readonly phase: "ready"; readonly branch: string }

/** One host-driven planning request; `onPhase(undefined)` means it ended without a ready branch. */
interface DirectPlanningRequest {
  readonly sessionId: string
  readonly objective: string
  readonly ask: PlanningAsk
  readonly onPhase: (phase: DirectPlanningPhase | undefined) => void
  /** Stops the planning; its roles are interrupted and nothing further is authored. */
  readonly signal: AbortSignal
}

type PlanningProposal = Extract<DiscoveryProposal, { kind: "proposal" }>

/**
 * Plan `objective` without the conversation's model: a structured discovery proposes the batch
 * (each discovery turn gets one format correction), the user answers its decisions through `ask`,
 * at most one revision follows an answer that differs from the recommendation, and the batch is
 * authored. Exactly one report reaches the conversation: the ready branch, the decline, the
 * cancellation or the failure. Resolves with that same outcome, after the report was delivered or
 * its delivery failure logged. Never rejects.
 */
async function runDirectPlanning(
  state: PlanningState,
  request: DirectPlanningRequest,
): Promise<DirectPlanningOutcome> {
  const { sessionId, objective, onPhase } = request
  let view: PlanningView = NO_PLANNING_VIEW
  let { signal } = request
  let ending: PlanningEnding
  try {
    const root = await sessionCheckoutRoot(state.api, sessionId, signal)
    view = await viewFor(state, sessionId, { root, objective, step: { kind: "loading" } })
    // A person's stop of the planning on screen stops it as the request's own signal does.
    signal = AbortSignal.any([signal, view.stopped])
    ending = await planDirectly(state, { ...request, signal }, view)
  } catch (error) {
    onPhase(undefined)
    ending = failureEnding(error, signal)
  }
  try {
    await notifier(state.api, sessionId).report(ending.report)
  } catch (error) {
    state.log(`planning report for ${sessionId} was not delivered: ${errorMessage(error)}`)
  }
  await closeView(state, sessionId, view, ending.close)
  return ending.outcome
}

async function planDirectly(
  state: PlanningState,
  request: DirectPlanningRequest,
  card: PlanningView,
): Promise<PlanningEnding> {
  const { sessionId, objective, signal, onPhase } = request
  onPhase({ phase: "discovering" })
  const discovered = await discover(state, sessionId, { objective, signal, card, ...STRUCTURED })
  const run = state.runs.get(sessionId)
  if (!(run && isPlainRecord(discovered) && typeof discovered.discovery === "string")) {
    throw new Error("planning discovery returned no proposal")
  }
  const reply = discovered.discovery
  try {
    return await operation(run, signal, () => decideAndAuthor(state, { request, run, reply }))
  } catch (error) {
    if (!run.record.branch) {
      throw error
    }
    onPhase(undefined)
    return failureEnding(error, signal, run.record)
  } finally {
    releaseRun(state, sessionId, run)
  }
}

async function decideAndAuthor(
  state: PlanningState,
  context: { request: DirectPlanningRequest; run: PlanningRun; reply: string },
): Promise<PlanningEnding> {
  const { request, run, reply } = context
  const { sessionId, objective, onPhase } = request
  let proposal = parseDiscoveryProposal(reply)
  if (proposal.kind === "rejected") {
    onPhase(undefined)
    return declinedEnding(proposal.reason)
  }
  const { decisions } = proposal
  let answers: readonly string[] = []
  if (decisions.length > 0) {
    onPhase({ phase: "deciding" })
    run.card?.step({ kind: "deciding" })
    const answered = await askUnlessAborted(request.ask, decisions, run.controller.signal)
    run.controller.signal.throwIfAborted()
    if (!answered) {
      onPhase(undefined)
      return cancelledEnding(decisions)
    }
    answers = validAnswers(decisions, answered)
    if (decisions.some((question, index) => answers[index] !== recommendedOption(question))) {
      onPhase({ phase: "discovering" })
      run.card?.step({ kind: "revising" })
      const revised = await reviseProposal(state, {
        sessionId,
        run,
        objective,
        proposal,
        decisions,
        answers,
      })
      if (revised.kind === "rejected") {
        onPhase(undefined)
        return declinedEnding(revised.reason)
      }
      proposal = revised
    }
  }
  onPhase({ phase: "authoring", plans: proposal.plans.length })
  run.card?.step({ kind: "authoring", plans: proposal.plans.length })
  await author(state, {
    sessionId,
    run,
    slug: proposal.slug,
    plans: plansWithDecisions(proposal.plans, decisions, answers),
  })
  const reviewed = run.record.readyOid
  if (reviewed === undefined) {
    throw new Error("planning authoring returned without a reviewed head")
  }
  onPhase({ phase: "ready", branch: run.record.branch })
  return readyEnding(run.record.branch, readyBranchSummary(run.record, reviewed))
}

/**
 * The one revision turn after the user chose against a recommendation: discovery again, under
 * the repository guard, with the prior proposal and decisions stated; the revision may ask nothing further.
 * @throws {Error} When the revision does not parse or still asks decisions.
 */
async function reviseProposal(
  state: PlanningState,
  revision: {
    sessionId: string
    run: PlanningRun
    objective: string
    proposal: Extract<DiscoveryProposal, { readonly kind: "proposal" }>
    decisions: readonly PlanningQuestion[]
    answers: readonly string[]
  },
): Promise<DiscoveryProposal> {
  const { sessionId, run, objective, proposal: initial, decisions, answers } = revision
  const revised = await withRepositoryGuard(run.repositoryKey, () =>
    runDiscovery(state, {
      sessionId,
      run,
      objective: `${objective}\n\nInitial proposal:\n${JSON.stringify({ slug: initial.slug, plans: initial.plans }, null, 2)}\n\nThe user has decided:\n${decisionLines(decisions, answers)}\nRevise the decomposition to honour these decisions, and reply with "decisions":[].`,
      ...STRUCTURED,
      forbidDecisions: true,
    }),
  )
  const proposal = parseDiscoveryProposal(revised.discovery)
  if (proposal.kind === "proposal" && proposal.decisions.length > 0) {
    throw new Error("the revised discovery proposal still asks decisions after the user answered")
  }
  return proposal
}

/** Resolves with the answers, or undefined once `signal` aborts even when the port has not settled. */
function askUnlessAborted(
  ask: PlanningAsk,
  questions: readonly PlanningQuestion[],
  signal: AbortSignal,
): Promise<readonly string[] | undefined> {
  if (signal.aborted) {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    const abandon = (): void => resolve(undefined)
    signal.addEventListener("abort", abandon, { once: true })
    ask(questions, signal).then(
      (answers) => {
        signal.removeEventListener("abort", abandon)
        resolve(answers)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abandon)
        reject(error)
      },
    )
  })
}

/**
 * One bounded answer per question.
 * @throws {Error} When the port answered a different number of questions or with an empty answer.
 */
function validAnswers(
  questions: readonly PlanningQuestion[],
  answered: readonly unknown[],
): readonly string[] {
  if (
    answered.length !== questions.length ||
    answered.some((answer) => typeof answer !== "string" || answer.trim() === "")
  ) {
    throw new Error(
      `the answers do not match the ${questions.length} planning question(s): each needs one nonempty answer`,
    )
  }
  return answered.map((answer) => excerpt(answer as string, MAX_PLANNING_ANSWER_CHARACTERS))
}

function decisionLines(decisions: readonly PlanningQuestion[], answers: readonly string[]): string {
  return decisions
    .map((decision, index) => `User decision: ${decision.question} → ${answers[index]}`)
    .join("\n")
}

/** Every plan's objective with the user's decisions appended, so each plan's architect honours them. */
function plansWithDecisions(
  plans: PlanningProposal["plans"],
  decisions: readonly PlanningQuestion[],
  answers: readonly string[],
): PlanBrief[] {
  if (decisions.length === 0) {
    return [...plans]
  }
  const lines = decisionLines(decisions, answers)
  return plans.map((plan) => ({ ...plan, objective: `${plan.objective}\n${lines}` }))
}

export type { DirectPlanningPhase, DirectPlanningRequest, PlanningAsk }
export { MAX_PLANNING_ANSWER_CHARACTERS, runDirectPlanning }
