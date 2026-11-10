/** The workflows a host starts without the conversation's model: implementation, repair and planning, each admitted and then run detached. */
import { runIsStoppable } from "./checkpointLock.ts"
import { REPAIR_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "./commandText.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import type { DirectPlanningPhase, PlanningAsk } from "./planningDirect.ts"
import { startAutoImplement } from "./pluginAutoImplement.ts"
import type { MakinaToolResult, PluginWorkflows } from "./pluginContract.ts"
import { implementTool } from "./pluginImplementTool.ts"
import { repairRequiredTargets } from "./repairTargets.ts"
import { forEachSequentially } from "./sequential.ts"
import { notifier } from "./sessionActivity.ts"
import { sessionCheckoutRoot } from "./sessions.ts"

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
  }) => Promise<MakinaToolResult>
  /**
   * Start auto mode: the plans whose run stopped are resumed and the remaining plans are
   * implemented, one after another, until no unfinished plan is left.
   */
  readonly startAutoImplementation: (start: {
    readonly sessionId: string
    readonly root: string
  }) => Promise<MakinaToolResult>
  readonly startRepair: (start: {
    readonly sessionId: string
    readonly target: string
  }) => Promise<MakinaToolResult>
  readonly startPlanning: (start: {
    readonly sessionId: string
    readonly objective: string
    readonly ask: PlanningAsk
  }) => Promise<MakinaToolResult>
  /** Where the conversation's host-driven planning stands; the last ready branch stays until the next start. */
  readonly planningStatus: (sessionId: string) => DirectPlanningPhase | undefined
}

/** A refused start, read like the implement tool's refusals. */
function refused(subject: string, error: unknown): MakinaToolResult {
  return { content: `${subject} refused: ${refusalReason(errorMessage(error))}`, failed: true }
}

/** Bind the direct workflows to one plugin instance's workflows and lifetime. */
function directWorkflows(workflows: PluginWorkflows): DirectWorkflows {
  const phases = new Map<string, DirectPlanningPhase>()
  return {
    // The plugin lifetime, not a command call, owns the run, so the run outlives the command.
    startImplementation: ({ sessionId, plan }) =>
      implementTool(
        workflows,
        { plan },
        { [SESSION_ID_FIELD]: sessionId, signal: workflows.lifetime.signal },
      ),
    startAutoImplementation: ({ sessionId, root }) =>
      startAutoImplement(workflows, { sessionId, root }),
    startRepair: (start) => startRepair(workflows, start),
    startPlanning: ({ sessionId, objective, ask }) => {
      if (objective.trim() === "") {
        return Promise.resolve(refused("Makina planning", new Error("an objective is required")))
      }
      const { signal } = workflows.lifetime
      let settled: Promise<void>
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
    },
    planningStatus: (sessionId) => phases.get(sessionId),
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
  let root: string
  try {
    lifetime.signal.throwIfAborted()
    root = await sessionCheckoutRoot(api, sessionId, lifetime.signal)
    await refuseLiveRuns(root, instructions)
    // Checked last, with no await before the repair claims the conversation.
    if (repairs.isPending(sessionId)) {
      throw new Error("refused: a repair is already pending in this conversation")
    }
  } catch (error) {
    return refused("Makina repair", error)
  }
  const notify = notifier(api, sessionId)
  const repaired = repairs
    .repairAutomatically(root, sessionId, instructions, { signal: lifetime.signal })
    .then(
      (verified) => notify.report(verified),
      (error: unknown) => notify.report(`Makina repair failed: ${errorMessage(error)}`),
    )
    .catch((error: unknown) =>
      log(`repair report for ${sessionId} was not delivered: ${errorMessage(error)}`),
    )
  ignoreRejection(lifetime.hold(repaired))
  let scope = "the plans with an unfinished run"
  if (target !== "") {
    scope = target
  }
  return { content: `Makina repair started for ${scope}.`, started: true }
}

/**
 * Refuse a repair whose published target plans have a live run or automatic repair; a lock whose
 * liveness is indeterminate counts as live. A planning-batch repair has no run to race.
 * @throws {Error} A refusal naming the live plan, or the target resolution's own refusal.
 */
async function refuseLiveRuns(root: string, instructions: string): Promise<void> {
  if (await draftRepairScope(root, instructions)) {
    return
  }
  await forEachSequentially(await repairRequiredTargets(root, instructions), async (slug) => {
    if (await runIsStoppable(root, slug)) {
      throw new Error(
        `refused: ${slug} has a live run or automatic repair; stop it with /${STOP_PLAN_COMMAND_TEXT.name} ${slug} before repairing it`,
      )
    }
  })
}

export type { DirectWorkflows }
export { directWorkflows }
