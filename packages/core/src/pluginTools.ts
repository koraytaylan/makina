import type { DirectWorkflows } from "./directWorkflows.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { PLANNING_ACTIONS, type Planning, type PlanningAction } from "./planning.ts"
import { planToolCallingNote } from "./planningPrompts.ts"
import { configToolDefinition } from "./pluginConfigTool.ts"
import type { MakinaTool, PluginWorkflows } from "./pluginContract.ts"
import { implementToolDefinition } from "./pluginImplementTool.ts"
import { guardedToolResult, withActivity } from "./pluginToolSupport.ts"
import { validatePlanToolDefinition } from "./pluginValidateTool.ts"
import { watchToolDefinition } from "./pluginWatchTool.ts"
import { recoverFactoryRun } from "./recover.ts"
import type { RepairAgents } from "./repairAgent.ts"
import { type SessionApi, sessionCheckoutRoot } from "./sessions.ts"
import type { ToolCalling } from "./types.ts"

/** Every model-facing tool, in registration order. */
function makinaTools(
  workflows: PluginWorkflows,
  toolCalling: ToolCalling,
  direct: DirectWorkflows,
): MakinaTool[] {
  const { api, log, planning, repairs } = workflows
  const tools = [
    validatePlanToolDefinition(api),
    planningToolDefinition(api, planning, toolCalling, direct),
    configToolDefinition(api, log),
    implementToolDefinition(workflows),
    watchToolDefinition({ api, log, direct }),
  ]
  tools.push(repairToolDefinition(api, repairs))
  // repair_feedback is admitted only by the /makina-repair spawn, a command the direct host does not register.
  if (toolCalling === "direct") {
    return tools
  }
  return [...tools, repairFeedbackToolDefinition(api, repairs)]
}

function planningToolDefinition(
  api: SessionApi,
  planning: Planning,
  toolCalling: ToolCalling,
  direct: DirectWorkflows,
): MakinaTool {
  return {
    name: "plan",
    description: `Main-chat planning control: discover high-level decomposition, then author the agreed plans on one committed branch through nested, concurrency-limited packet authors and scoped independent architect reviews; bound plan architects alone may request packet authors, packet retirements or checkpoints; never approves or implements. ${planToolCallingNote(toolCalling)}`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...PLANNING_ACTIONS] },
        objective: { type: "string" },
        slug: { type: "string" },
        plans: {
          type: "array",
          items: {
            type: "object",
            properties: {
              slug: { type: "string" },
              objective: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" }, uniqueItems: true },
            },
            required: ["slug", "objective", "dependsOn"],
            additionalProperties: false,
          },
        },
        file: { type: "string" },
        instructions: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.plan,
    execute: (input, execution) => {
      const { action, objective } = input as { action?: unknown; objective?: unknown }
      const text = planningActivity(action)
      return guardedToolResult("result", () =>
        withActivity({
          api,
          execution,
          text,
          notify: action === "discover" || action === "author",
          work: async () => {
            if (action === "direct") {
              return await restatedPlanning(direct, execution.sessionID, objective)
            }
            return await planning.execute(execution.sessionID, input, execution.signal)
          },
        }),
      )
    },
  }
}

/** Heartbeat text for each `makina_plan` action shown while the host works on it. */
const PLANNING_ACTIVITY: Readonly<Record<PlanningAction, string>> = {
  discover: "Planning discovery is still active; the host is investigating the repository.",
  author: "Planning authoring is still active; the host is authoring and reviewing the plan batch.",
  packet: "A nested packet author is still writing its task packet.",
  retire: "The host is retiring an obsolete task packet.",
  checkpoint: "The host is committing the plan checkpoint.",
  direct:
    "The host is restating and planning the goal the chat handed back, asking its decisions in dialogs.",
}

/**
 * Heartbeat text for a planning tool call; an unknown action (which the
 * planning host then rejects) falls back to the discovery text.
 */
function planningActivity(action: unknown): string {
  if (typeof action === "string" && Object.hasOwn(PLANNING_ACTIVITY, action)) {
    return PLANNING_ACTIVITY[action as PlanningAction]
  }
  return PLANNING_ACTIVITY.discover
}

function repairFeedbackToolDefinition(api: SessionApi, repairs: RepairAgents): MakinaTool {
  return {
    name: "repair_feedback",
    description:
      "Wait for this conversation's admitted repair, which the host drives itself through a repair architect and an independent review architect, returning success only after independent targeted-plan validation; cancels all roles on interruption and retains transcripts, without starting implementation.",
    input: { type: "object", properties: {}, additionalProperties: false },
    permission: MAKINA_PERMISSIONS.repairFeedback,
    execute: (_input, execution) =>
      guardedToolResult("feedback", () =>
        withActivity({
          api,
          execution,
          text: "Repair feedback is still active; the host is awaiting independent review.",
          notify: true,
          work: () => repairs.feedback(execution.sessionID, execution.signal),
        }),
      ),
  }
}

/**
 * The recovery tool. A repair's own architect calls it to recover the run it repairs, so its call
 * follows the repair's rule (its changed published record supersedes the run's in-run amendment),
 * as the host's recovery after the pass does; a refusal there would contradict what the host then
 * accepts. Any other caller's recovery refuses such a record.
 */
function repairToolDefinition(api: SessionApi, repairs: RepairAgents): MakinaTool {
  return {
    name: "repair",
    description:
      "Recover a failed or stopped plan's stale factory baseline from the current published plan without starting implementation; locks the run, verifies reachable completion and clean owned checkouts, preserves history and a checkpoint backup, and refuses to discard unlanded implementation.",
    input: {
      type: "object",
      properties: { plan: { type: "string", minLength: 1 } },
      required: ["plan"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.repair,
    execute: (rawInput, execution) =>
      // Validation and the session lookup run inside the guard, before the heartbeat starts.
      guardedToolResult("report", async () => {
        const input = (rawInput ?? {}) as { plan?: unknown }
        if (typeof input.plan !== "string" || !input.plan.trim()) {
          throw new Error("plan is required")
        }
        const plan = input.plan.trim()
        const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
        return withActivity({
          api,
          execution,
          text: "Plan recovery is still active; the host is checking the saved run.",
          notify: true,
          work: () =>
            recoverFactoryRun(root, plan, {
              repairSupersedesAmendment: repairs.isRepairWorker(execution.sessionID),
            }),
        })
      }),
  }
}

/**
 * The chat's hand-back of a restated goal: the planning starts only where a restatement is pending,
 * and a refusal fails the tool call with its cause.
 */
async function restatedPlanning(
  direct: DirectWorkflows,
  sessionId: string,
  objective: unknown,
): Promise<string> {
  let goal = ""
  if (typeof objective === "string") {
    goal = objective
  }
  const started = await direct.startRestatedPlanning({ sessionId, objective: goal })
  if (started.failed === true) {
    throw new Error(started.content)
  }
  return started.content
}

export { makinaTools }
