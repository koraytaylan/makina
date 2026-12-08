/** Every slash command in registration order, with the init, implement, plan, repair and stop-plan commands; the watch command is its own module. */
import { basename } from "node:path"
import { startPlanAuthor } from "./author.ts"
import { requestStop } from "./checkpointStop.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_EXAMPLE_ARGUMENT,
} from "./commandText.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { initializeMakina } from "./init.ts"
import { parseInitArguments } from "./initAnswers.ts"
import { startItemIfNamed } from "./itemImplement.ts"
import {
  commandArgument,
  implementCommandPrefixPattern,
  initCommandPrefixPattern,
  planCommandPrefixPattern,
  stopPlanCommandPrefixPattern,
} from "./patterns.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { loadRunTarget } from "./pluginAdmission.ts"
import { approvalCommandDefinition } from "./pluginApprovalCommand.ts"
import { startAutoImplement } from "./pluginAutoImplement.ts"
import {
  type MakinaCommand,
  type MakinaHost,
  type PluginWorkflows,
  toolCallingOf,
} from "./pluginContract.ts"
import type { RepairAgents } from "./repairAgent.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { admitSessionPrompt, notifier } from "./sessionActivity.ts"
import {
  type CommandRequest,
  type SessionApi,
  sessionCheckoutRoot,
  sessionLocation,
} from "./sessions.ts"
import type { ToolCalling } from "./types.ts"
import { watchCommandDefinition } from "./watchCommand.ts"

/** `/makina-init` refuses with this before any scaffold when the host cannot move the session. */
const INIT_MOVE_UNAVAILABLE_REFUSAL =
  "refused: host cannot move this session to the initialized directory"

/** Every slash command, in registration order. */
function makinaCommands(workflows: PluginWorkflows, host: MakinaHost): MakinaCommand[] {
  const { api, repairs } = workflows
  return [
    initCommandDefinition(api, host.moveSession, toolCallingOf(host)),
    implementCommandDefinition(workflows),
    planCommandDefinition({ ...workflows, toolCalling: toolCallingOf(host) }),
    approvalCommandDefinition(workflows),
    repairCommandDefinition(api, repairs),
    stopPlanCommandDefinition(api, host.stopPlanDescription),
    watchCommandDefinition(workflows),
  ]
}

function initCommandDefinition(
  api: SessionApi,
  moveSession: MakinaHost["moveSession"],
  toolCalling: ToolCalling,
): MakinaCommand {
  return {
    ...INIT_COMMAND_TEXT,
    execute: async (input) => {
      const notify = notifier(api, input.sessionID)
      let initialized: Awaited<ReturnType<typeof initializeMakina>>
      try {
        if (!moveSession) {
          throw new Error(INIT_MOVE_UNAVAILABLE_REFUSAL)
        }
        const { folder, answers, setup, skipCheck } = parseInitArguments(
          commandArgument(input.prompt.text, initCommandPrefixPattern),
        )
        await notify.notice("Makina initialization: setting up this folder.")
        // This host asks its questions in the TUI, which sends their answers as these flags: with none,
        // the defaults apply, and nothing here ever waits for a dialog.
        initialized = await initializeMakina(
          await sessionLocation(api, input.sessionID),
          folder || undefined,
          toolCalling,
          { answers, setup, skipCheck },
        )
      } catch (error) {
        await notify.notice(`Makina initialization failed: ${errorMessage(error)}`)
        return
      }
      // Notices spend no model turn: initialization is complete, or refused, on its own.
      try {
        await moveSession(input.sessionID, initialized.directory)
      } catch (error) {
        // The commit stands: report it with the move blocker, which already names the retained directory.
        await notify.notice(`${initialized.report} Blocker: ${errorMessage(error)}`)
        return
      }
      await notify.notice(
        `${initialized.report} Current session moved to ${initialized.directory}.`,
      )
    },
  }
}

function repairCommandDefinition(api: SessionApi, repairs: RepairAgents): MakinaCommand {
  return {
    name: REPAIR_COMMAND_NAME,
    description:
      "Start a host-driven repair: an architect repairs the targeted plans and another architect validates them independently and read-only; the verified outcome is reported here without starting implementation.",
    execute: (input) => repairCommand(api, repairs, input),
  }
}

/** Spawn repair work and hand the invoking conversation feedback coordination without waiting for completion. */
async function repairCommand(
  api: SessionApi,
  repairs: RepairAgents,
  input: CommandRequest,
): Promise<void> {
  try {
    const root = await sessionCheckoutRoot(api, input.sessionID)
    await repairs.start(root, input)
  } catch (error) {
    await notifier(api, input.sessionID).notice(
      `Makina repair handoff failed: ${errorMessage(error)}`,
    )
  }
}

/** The stop-plan command, described as the host supplies it; the description names that host's confirmation. */
function stopPlanCommandDefinition(api: SessionApi, description: string): MakinaCommand {
  return {
    name: STOP_PLAN_COMMAND_TEXT.name,
    description,
    execute: (input) => stopPlanCommand(api, input),
  }
}

/** Resolve the active plan and write the stop marker observed by the run's kill switch. */
async function stopPlanCommand(api: SessionApi, input: CommandRequest): Promise<void> {
  const notify = notifier(api, input.sessionID)
  const raw = commandArgument(input.prompt.text, stopPlanCommandPrefixPattern)
  if (raw === "") {
    // Usage needs no host lookup, so a bare command works outside Git as well.
    await notify.notice(
      `Usage: /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_ARGUMENT_HINT} — e.g. /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_EXAMPLE_ARGUMENT}`,
    )
    return
  }
  try {
    const root = await sessionCheckoutRoot(api, input.sessionID)
    const slug = basename(await resolvePlanDir(root, raw))
    await requestStop(root, slug, "chat")
    await notify.notice(
      `Stop requested for ${slug}: the host interrupts active work; landed work is preserved.`,
    )
  } catch (error) {
    await notify.notice(`Makina stop failed: ${errorMessage(error)}`)
  }
}

function implementCommandDefinition(workflows: PluginWorkflows): MakinaCommand {
  return {
    name: IMPLEMENT_COMMAND_NAME,
    description:
      "Run a Makina plan from this chat: the host drives each task through developer, reviewer, and architect subagents, with role-and-task-ID titles, and reports here. Without a plan, it starts auto mode: it resumes the stopped runs and implements the remaining plans, one after another, until no unfinished plan is left.",
    execute: (input) => implementCommand(workflows, input),
  }
}

/**
 * Record the command in the main conversation and return as soon as its prompt is admitted.
 * Without a plan the command starts auto mode instead: it resumes the stopped runs and
 * implements the remaining plans, one after another, until no unfinished plan is left.
 */
async function implementCommand(workflows: PluginWorkflows, input: CommandRequest): Promise<void> {
  const { api, toolCalling } = workflows
  const mode = input.delivery ?? "steer"
  const raw = commandArgument(input.prompt.text, implementCommandPrefixPattern)
  const notify = notifier(api, input.sessionID)
  if (raw === "") {
    try {
      const root = await sessionCheckoutRoot(api, input.sessionID, workflows.lifetime.signal)
      const started = await startAutoImplement(workflows, { sessionId: input.sessionID, root })
      await notify.notice(started.content)
    } catch (error) {
      await notify.notice(`Makina auto mode refused: ${errorMessage(error)}`)
    }
    return
  }
  try {
    // With a tracker as the source of work the argument is a tracker item, run end to end.
    const root = await sessionCheckoutRoot(api, input.sessionID, workflows.lifetime.signal)
    const item = await startItemIfNamed(workflows, {
      sessionId: input.sessionID,
      root,
      argument: raw,
    })
    if (item !== undefined) {
      await notify.notice(item.content)
      return
    }
  } catch (error) {
    await notify.notice(`Makina implementation refused: ${refusalReason(errorMessage(error))}`)
    return
  }
  try {
    // The command and the tool share one read-only pre-check (path, config, plan
    // and publication), so a target the tool would refuse never costs a model turn.
    await loadRunTarget(await sessionCheckoutRoot(api, input.sessionID), raw)
  } catch (error) {
    await notify.notice(`Makina implementation refused: ${refusalReason(errorMessage(error))}`)
    return
  }
  const implementCallName = permissionCallName(toolCalling, MAKINA_PERMISSIONS.implement)
  try {
    await admitSessionPrompt(api, {
      ...input.prompt,
      [SESSION_ID_FIELD]: input.sessionID,
      delivery: mode,
      text: `/${IMPLEMENT_COMMAND_NAME} ${raw}\n\nThis chat starts this Makina implementation; briefly acknowledge the run, then call ${implementCallName} exactly once with ${JSON.stringify({ plan: raw })}. The host owns scheduling, every task's stages, the developer/reviewer/architect roles, gates, commits, and landing; do not perform their work yourself or spawn alternative workers. The tool starts the run in the background and returns after admission; do not wait on it, re-call it, or start alternative work, and keep this conversation available for steering. Progress milestones are informational: do not acknowledge them individually. When the framed final report arrives, relay it without starting further work; a refused or failed outcome is not success, and do not retry automatically.`,
    })
  } catch (error) {
    // Like plan and repair, a failed handoff is a notice, never a rejection to the host.
    await notify.notice(`Makina implementation handoff failed: ${errorMessage(error)}`)
  }
}

function planCommandDefinition(dependencies: PlanDependencies): MakinaCommand {
  return {
    name: PLAN_COMMAND_NAME,
    description:
      "Make this chat the planning orchestrator: preflight, discover plan boundaries, and delegate branch-based authoring with scoped independent reviews.",
    execute: (input) => planCommand(dependencies, input),
  }
}

/** Host capabilities the plan command binds to its authoring run. */
type PlanDependencies = Pick<PluginWorkflows, "api" | "log" | "planning"> & {
  readonly toolCalling: ToolCalling
}

/** Hand authoring to the invoking conversation without publishing or implementing its draft. */
async function planCommand(dependencies: PlanDependencies, input: CommandRequest): Promise<void> {
  const { api, log, planning, toolCalling } = dependencies
  const mode = input.delivery ?? "steer"
  const objective = commandArgument(input.prompt.text, planCommandPrefixPattern)
  if (objective === "") {
    await notifier(api, input.sessionID).notice(
      `Usage: /${PLAN_COMMAND_NAME} <objective> — e.g. /${PLAN_COMMAND_NAME} add a retry budget to the HTTP client`,
    )
    return
  }
  // Whether begin replaced this conversation's request; only then may a failure release it.
  let begun = false
  try {
    // Every refusable pre-admission step (host lookup, non-Git location) runs
    // before begin, which replaces this conversation's retained discovery run.
    const root = await sessionCheckoutRoot(api, input.sessionID)
    planning.begin(input.sessionID, input.prompt)
    begun = true
    await startPlanAuthor({
      api,
      root,
      [INVOKING_SESSION_ID_KEY]: input.sessionID,
      objective,
      delivery: mode,
      attachments: input.prompt,
      toolCalling,
    })
  } catch (error) {
    // A start refused before begin (a failed host lookup or a location outside
    // Git) leaves any retained discovery run, and an earlier admitted request's
    // attachments and owner registration, untouched. Once begin has replaced
    // the run, a failed admission only drops this request's attachments and
    // owner registration: the old run is not restored, because a partly
    // admitted prompt must not author from a decomposition for a different
    // objective.
    if (begun) {
      planning.abandon(input.sessionID)
    }
    log(`plan command failed: ${errorMessage(error)}`)
    await notifier(api, input.sessionID).notice(
      `Makina plan authoring failed: ${errorMessage(error)}`,
    )
  }
}

export { INIT_MOVE_UNAVAILABLE_REFUSAL, makinaCommands }
