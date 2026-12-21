/** The workflows a host starts without the conversation's model: implementation, repair, planning and the watch, each admitted and then run detached. */
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { startItemIfNamed } from "./itemImplement.ts"
import { journalFailure } from "./journal.ts"
import { ignoreRejection } from "./noop.ts"
import type { DirectPlanningPhase, PlanningAsk } from "./planningDirect.ts"
import type { DirectPlanningOutcome } from "./planningDirectEnding.ts"
import { planningRestatement } from "./planningPrompts.ts"
import type { RunTargetIdentity } from "./pluginAdmission.ts"
import { startAutoImplement } from "./pluginAutoImplement.ts"
import type { MakinaToolResult, PluginWorkflows } from "./pluginContract.ts"
import { implementTool } from "./pluginImplementTool.ts"
import { admitSessionPrompt, notifier } from "./sessionActivity.ts"
import { sessionCheckoutRoot } from "./sessions.ts"
import { type WatchRequest, watchCommand } from "./watchCommand.ts"

/** Longest objective excerpt the planning start line quotes. */
const MAX_OBJECTIVE_EXCERPT_CHARACTERS = 200

/**
 * Workflows a host starts directly from its own commands. Each start returns one line once the
 * work is admitted or refused; the work itself runs detached for the plugin's lifetime, and its
 * outcome reaches the conversation as a final report.
 */
interface DirectWorkflows {
  readonly startImplementation: (start: {
    readonly sessionId: string
    readonly plan: string
    readonly expected?: RunTargetIdentity
  }) => Promise<MakinaToolResult>
  /**
   * Start auto mode: the plans whose run stopped are resumed and the remaining plans are
   * implemented, one after another, until no unfinished plan is left.
   */
  readonly startAutoImplementation: (start: {
    readonly sessionId: string
    readonly root: string
  }) => Promise<MakinaToolResult>
  /**
   * With a tracker as the source of work, a number or key in `argument` is a tracker item: start its
   * end-to-end run or refuse the item argument. Undefined when `argument` names a plan, or no
   * tracker is the source.
   */
  readonly startItemImplementation: (start: {
    readonly sessionId: string
    readonly root: string
    readonly argument: string
  }) => Promise<MakinaToolResult | undefined>
  readonly startRepair: (start: {
    readonly sessionId: string
    readonly target: string
  }) => Promise<MakinaToolResult>
  /**
   * Start a host-driven planning by asking the conversation's chat to restate the goal first; the
   * chat hands the restated goal back through `startRestatedPlanning`.
   */
  readonly requestRestatement: (start: {
    readonly sessionId: string
    readonly objective: string
  }) => Promise<MakinaToolResult>
  /**
   * Start the planning of the restated goal a chat hands back, only while a restatement of this
   * conversation is pending, and only on a host that asks decisions through a dialog port.
   */
  readonly startRestatedPlanning: (start: {
    readonly sessionId: string
    readonly objective: string
  }) => Promise<MakinaToolResult>
  /** Where the conversation's host-driven planning stands; the last ready branch stays until the next start. */
  readonly planningStatus: (sessionId: string) => DirectPlanningPhase | undefined
  /** Answer one `/makina-watch`: start the watch, stop it, or describe it. */
  readonly watch: (request: WatchRequest) => Promise<MakinaToolResult>
}

/** A refused start, read like the implement tool's refusals. */
function refused(subject: string, error: unknown): MakinaToolResult {
  journalFailure(subject, error)
  return { content: `${subject} refused: ${refusalReason(errorMessage(error))}`, failed: true }
}

/** Start a host-driven planning of `objective`, its decisions asked through `ask`, detached for the plugin's lifetime. */
function startDirectPlanning(
  workflows: PluginWorkflows,
  phases: Map<string, DirectPlanningPhase>,
  start: { readonly sessionId: string; readonly objective: string; readonly ask: PlanningAsk },
): Promise<MakinaToolResult> {
  const { sessionId, objective, ask } = start
  if (objective.trim() === "") {
    return Promise.resolve(refused("Makina planning", new Error("an objective is required")))
  }
  const { signal } = workflows.lifetime
  let settled: Promise<DirectPlanningOutcome>
  try {
    signal.throwIfAborted()
    settled = workflows.planning.planDirectly({
      sessionId,
      objective,
      ask,
      signal,
      onPhase: (phase) => {
        if (phase) {
          phases.set(sessionId, phase)
        } else {
          phases.delete(sessionId)
        }
      },
    })
  } catch (error) {
    return Promise.resolve(refused("Makina planning", error))
  }
  ignoreRejection(workflows.lifetime.hold(settled))
  return Promise.resolve({
    content: `Planning started: ${excerpt(objective.trim(), MAX_OBJECTIVE_EXCERPT_CHARACTERS)}`,
  })
}

/**
 * Ask the conversation's chat to restate `objective` and hand it back through the plan tool's
 * `direct` action; the conversation is pending until that hand-back arrives or the admission fails.
 */
function requestDirectRestatement(
  workflows: PluginWorkflows,
  restating: Set<string>,
  start: { readonly sessionId: string; readonly objective: string },
): Promise<MakinaToolResult> {
  const { sessionId } = start
  const goal = start.objective.trim()
  if (goal === "") {
    return Promise.resolve(refused("Makina planning", new Error("an objective is required")))
  }
  restating.add(sessionId)
  return workflows.planning
    .announce(sessionId, goal, "restating")
    .then(() =>
      admitSessionPrompt(workflows.api, {
        [SESSION_ID_FIELD]: sessionId,
        text: planningRestatement(goal, workflows.toolCalling),
      }),
    )
    .then(
      () => ({
        content: `Planning: this chat restates ${excerpt(goal, MAX_OBJECTIVE_EXCERPT_CHARACTERS)} first, then plans it`,
        started: true,
      }),
      (error: unknown) => {
        restating.delete(sessionId)
        workflows.planning.abandon(sessionId, errorMessage(error))
        return refused("Makina planning", error)
      },
    )
}

/** Bind the direct workflows to one plugin instance's workflows and lifetime. */
function directWorkflows(workflows: PluginWorkflows, planningAsk?: PlanningAsk): DirectWorkflows {
  const phases = new Map<string, DirectPlanningPhase>()
  // Conversations whose requested restatement a chat has not handed back yet.
  const restating = new Set<string>()
  return {
    // The plugin lifetime, not a command call, owns the run, so the run outlives the command.
    startImplementation: ({ sessionId, plan, expected }) =>
      implementTool(
        workflows,
        { plan },
        { [SESSION_ID_FIELD]: sessionId, signal: workflows.lifetime.signal },
        expected,
      ),
    startAutoImplementation: ({ sessionId, root }) =>
      startAutoImplement(workflows, { sessionId, root }),
    startItemImplementation: (start) => startItemIfNamed(workflows, start),
    startRepair: (start) => workflows.lifetime.hold(startRepair(workflows, start)),
    requestRestatement: (start) => requestDirectRestatement(workflows, restating, start),
    startRestatedPlanning: ({ sessionId, objective }) => {
      if (!restating.delete(sessionId)) {
        return Promise.resolve(
          refused("Makina planning", new Error("no restated goal is pending in this conversation")),
        )
      }
      if (planningAsk === undefined) {
        return Promise.resolve(
          refused("Makina planning", new Error("this host asks no planning decisions")),
        )
      }
      return startDirectPlanning(workflows, phases, { sessionId, objective, ask: planningAsk })
    },
    planningStatus: (sessionId) => phases.get(sessionId),
    watch: (request) => watchCommand(workflows, request),
  }
}

/**
 * Admit a repair and run it detached, reporting its verified outcome or failure to the
 * conversation. A repair of a plan whose run or automatic repair is live is refused, since
 * repairing under a live run would race it.
 */
async function startRepair(
  workflows: PluginWorkflows,
  start: { readonly sessionId: string; readonly target: string },
): Promise<MakinaToolResult> {
  const { api, repairs, lifetime, log } = workflows
  const { sessionId } = start
  const target = start.target.trim()
  const instructions = `/${REPAIR_COMMAND_NAME} ${target}`.trim()
  let scope: string
  try {
    lifetime.signal.throwIfAborted()
    const root = await sessionCheckoutRoot(api, sessionId, lifetime.signal)
    scope = await repairs.admitDirect(root, sessionId, instructions, { signal: lifetime.signal })
  } catch (error) {
    return refused("Makina repair", error)
  }
  const notify = notifier(api, sessionId)
  const repaired = repairs
    .feedback(sessionId, lifetime.signal)
    .then(
      (verified) => notify.report(verified),
      (error: unknown) => notify.report(`Makina repair failed: ${errorMessage(error)}`),
    )
    .catch((error: unknown) =>
      log(`repair report for ${sessionId} was not delivered: ${errorMessage(error)}`),
    )
  ignoreRejection(lifetime.hold(repaired))
  return {
    content: `Repairing ${scope}; its verified outcome arrives as a summary.`,
    started: true,
  }
}

export type { DirectWorkflows }
export { directWorkflows }
