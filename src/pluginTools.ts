/** Every model-facing tool in registration order, with the planning, repair and task tool definitions. */
import { errorMessage, isRefusal } from "./errorMessage.ts"
import { MAKINA_PERMISSIONS, toolResult } from "./permissions.ts"
import { PLANNING_ACTIONS, type Planning, type PlanningAction } from "./planning.ts"
import { planToolCallingNote } from "./planningPrompts.ts"
import { configToolDefinition } from "./pluginConfigTool.ts"
import type { MakinaTool, PluginWorkflows } from "./pluginContract.ts"
import { implementToolDefinition } from "./pluginImplementTool.ts"
import { guardedToolResult, withActivity } from "./pluginToolSupport.ts"
import { validatePlanToolDefinition } from "./pluginValidateTool.ts"
import { recoverFactoryRun } from "./recover.ts"
import type { RepairAgents } from "./repairAgent.ts"
import { type SessionApi, sessionCheckoutRoot } from "./sessions.ts"
import { boundedProgress, executeTaskAction } from "./taskAction.ts"
import { TASK_ACTION, TASK_INSTRUCTIONS_LIMIT } from "./taskOrchestratorTypes.ts"
import type { ToolCalling } from "./types.ts"

/** Every model-facing tool, in registration order. */
function makinaTools(workflows: PluginWorkflows, toolCalling: ToolCalling): MakinaTool[] {
  const { api, log, planning, repairs, drivesStages } = workflows
  const tools = [
    validatePlanToolDefinition(api),
    planningToolDefinition(api, planning, toolCalling),
    configToolDefinition(api, log),
    implementToolDefinition(workflows),
  ]
  // Only a coordinator calls the task tool, and a host that drives its own stages runs none.
  if (!drivesStages) {
    tools.push(taskToolDefinition(api))
  }
  tools.push(repairToolDefinition(api))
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
      const { action } = input as { action?: unknown }
      const text = planningActivity(action)
      return guardedToolResult("result", () =>
        withActivity({
          api,
          execution,
          text,
          notify: action === "discover" || action === "author",
          work: () => planning.execute(execution.sessionID, input, execution.signal),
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
      "Drive this conversation's repair orchestrator and its nested repair architect and independent review architect loop, returning success only after independent targeted-plan validation; cancels all roles on interruption and retains transcripts, without starting implementation.",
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

function repairToolDefinition(api: SessionApi): MakinaTool {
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
          work: () => recoverFactoryRun(root, plan),
        })
      }),
  }
}

function taskToolDefinition(api: SessionApi): MakinaTool {
  return {
    name: "task",
    description:
      "Task/repair-orchestrator control: advance this caller's bound workflow through its next host-authorized developer, architect, gate, reviewer, or landing stage, spawning and awaiting nested role children; failures guide retries and exhausted developer retries transfer actual work to the architect with full history; action=architect requests a task consultation or deadlocked repair takeover; done=true requires a verified terminal outcome; other sessions cannot use it.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [TASK_ACTION.advance, TASK_ACTION.architect] },
        instructions: {
          type: "string",
          maxLength: TASK_INSTRUCTIONS_LIMIT,
          description:
            "A short corrective direction for the worker, or a brief question for the architect; never paste reports, logs or code, since the host forwards the evidence itself",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.task,
    execute: async (input, execution) => {
      try {
        return toolResult(
          boundedProgress(
            await withActivity({
              api,
              execution,
              text: "Task workflow is still active; the host is running a role stage.",
              notify: false,
              work: () => executeTaskAction(execution.sessionID, input, execution.signal),
            }),
          ),
        )
      } catch (error) {
        // Only a refusal is a tool result; a stop or abort must unwind the caller.
        const message = errorMessage(error)
        if (!isRefusal(message)) {
          throw error
        }
        return toolResult({ ok: false, error: message })
      }
    },
  }
}

export { makinaTools }
