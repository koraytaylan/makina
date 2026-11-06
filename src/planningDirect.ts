/** Host-driven planning: structured discovery, the user's decisions through a host dialog port, authoring, and the report. */
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { draftRepairReference } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { shellQuote } from "./execution.ts"
import { author, readyBranchSummary } from "./planningAuthor.ts"
import { discover, operation, runDiscovery, withRepositoryGuard } from "./planningDiscover.ts"
import {
  type DiscoveryOptions,
  type DiscoveryProposal,
  parseDiscoveryProposal,
} from "./planningProposal.ts"
import type { PlanningQuestion } from "./planningQuestion.ts"
import { PLANNING_RECORD_EXTENSION } from "./planningRecords.ts"
import { type PlanningState, planningRegistry } from "./planningState.ts"
import type { PlanBrief, PlanningRecord, PlanningRun } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"
import { notifier } from "./sessionActivity.ts"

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
 * cancellation or the failure. Never rejects.
 */
async function runDirectPlanning(
  state: PlanningState,
  request: DirectPlanningRequest,
): Promise<void> {
  const { sessionId, signal, onPhase } = request
  let report: string
  try {
    report = await planDirectly(state, request)
  } catch (error) {
    onPhase(undefined)
    report = failureReport(error, signal)
  }
  try {
    await notifier(state.api, sessionId).report(report)
  } catch (error) {
    state.log(`planning report for ${sessionId} was not delivered: ${errorMessage(error)}`)
  }
}

async function planDirectly(state: PlanningState, request: DirectPlanningRequest): Promise<string> {
  const { sessionId, objective, signal, onPhase } = request
  onPhase({ phase: "discovering" })
  const discovered = await discover(state, sessionId, { objective, signal, ...STRUCTURED })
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
    return `${retainedBatchNotice(run.record)}\n${failureReport(error, signal)}`
  } finally {
    releaseRun(state, sessionId, run)
  }
}

async function decideAndAuthor(
  state: PlanningState,
  context: { request: DirectPlanningRequest; run: PlanningRun; reply: string },
): Promise<string> {
  const { request, run, reply } = context
  const { sessionId, objective, onPhase } = request
  let proposal = parseDiscoveryProposal(reply)
  if (proposal.kind === "rejected") {
    onPhase(undefined)
    return `Planning declined: ${proposal.reason}`
  }
  const { decisions } = proposal
  let answers: readonly string[] = []
  if (decisions.length > 0) {
    onPhase({ phase: "deciding" })
    const answered = await askUnlessAborted(request.ask, decisions, run.controller.signal)
    run.controller.signal.throwIfAborted()
    if (!answered) {
      onPhase(undefined)
      return cancelledReport(decisions)
    }
    answers = validAnswers(decisions, answered)
    if (decisions.some((question, index) => answers[index] !== recommendedOption(question))) {
      onPhase({ phase: "discovering" })
      const revised = await reviseProposal(state, { sessionId, run, objective, decisions, answers })
      if (revised.kind === "rejected") {
        onPhase(undefined)
        return `Planning declined: ${revised.reason}`
      }
      proposal = revised
    }
  }
  onPhase({ phase: "authoring", plans: proposal.plans.length })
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
  return readyBranchSummary(run.record, reviewed)
}

/**
 * The one revision turn after the user chose against a recommendation: discovery again, under
 * the repository guard, with the decisions stated; the revision may ask nothing further.
 * @throws {Error} When the revision does not parse or still asks decisions.
 */
async function reviseProposal(
  state: PlanningState,
  revision: {
    sessionId: string
    run: PlanningRun
    objective: string
    decisions: readonly PlanningQuestion[]
    answers: readonly string[]
  },
): Promise<DiscoveryProposal> {
  const { sessionId, run, objective, decisions, answers } = revision
  const revised = await withRepositoryGuard(run.repositoryKey, () =>
    runDiscovery(state, {
      sessionId,
      run,
      objective: `${objective}\n\nThe user has decided:\n${decisionLines(decisions, answers)}\nRevise the decomposition to honour these decisions, and reply with "decisions":[].`,
      ...STRUCTURED,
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

function recommendedOption(question: PlanningQuestion): string | undefined {
  return question.options[question.recommended]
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

function cancelledReport(decisions: readonly PlanningQuestion[]): string {
  const listed = decisions
    .map(
      (decision) =>
        `- ${decision.question} (options: ${decision.options.join(" | ")}; recommended: ${recommendedOption(decision)})`,
    )
    .join("\n")
  return `Planning cancelled: ${decisions.length} decision(s) unanswered, so no planning branch was created.\n${listed}`
}

/**
 * What a planning that ended after creating its branch leaves behind and the two ways out. The batch
 * is kept, as on every host: its commits are repairable work and only an explicit choice drops them.
 * Stated before the cause, whose length a transcript may cut.
 */
function retainedBatchNotice(record: PlanningRecord): string {
  const { branch, directory, root, plans } = record
  const repository = `git -C ${shellQuote(root)}`
  const recordFile = `${directory}${PLANNING_RECORD_EXTENSION}`
  return [
    `Planning left batch ${branch} unreviewed: it cannot be approved until repaired, and a new plan of the same goal takes the next free numbers beside it.`,
    `Remains: branch ${branch}, checkout ${directory}, record ${recordFile}, reserved plans ${plans.map((plan) => plan.slug).join(", ")}.`,
    `To continue it: /${REPAIR_COMMAND_NAME} ${draftRepairReference(record)}`,
    `To discard it: ${repository} worktree remove --force ${shellQuote(directory)} && ${repository} branch -D ${shellQuote(branch)} && rm -f ${shellQuote(recordFile)}`,
  ].join("\n")
}

function failureReport(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) {
    return `Planning stopped before a planning branch was ready: ${errorMessage(signal.reason)}`
  }
  return `Planning failed: ${errorMessage(error)}`
}

/**
 * Release the conversation's discovery once host-driven planning ends without authoring it; an
 * authored batch was released by authoring, and a run that replaced this one is left alone.
 */
function releaseRun(state: PlanningState, sessionId: string, run: PlanningRun): void {
  if (state.runs.get(sessionId) !== run) {
    return
  }
  state.runs.delete(sessionId)
  if (!state.requests.has(sessionId) && planningRegistry().owners.get(sessionId) === state.owner) {
    planningRegistry().owners.delete(sessionId)
  }
}

export type { DirectPlanningPhase, DirectPlanningRequest, PlanningAsk }
export { MAX_PLANNING_ANSWER_CHARACTERS, runDirectPlanning }
