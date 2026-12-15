/** Task implementation workers: owner role, brief, reply classification, the worker turn and its retirement. */

import { recordRoleTurn } from "./cardRoleSessions.ts"
import { contentIdentity } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { CHILD_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { finishTrackedSession, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { developerRules, implementingArchitectRules } from "./factoryRoles.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { acceptanceChecks, architectTaskChecks } from "./planChecks.ts"
import { approvedPlanRef } from "./planRecord.ts"
import { architectTakeoverPacket, developBriefPacket } from "./prompts.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { SessionContentFilterError } from "./sessionContentFilterError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import { type TaskDriveState, taskStage, taskTurnOptions } from "./taskRunState.ts"
import { announceTaskStep, runCardAgentSink } from "./taskStages.ts"
import type { Gate, PermissionRule, Plan, Task } from "./types.ts"

/**
 * The implementation brief for the task's current owner: the architect
 * takeover packet once the architect owns implementation, otherwise the
 * developer brief, both naming the owner's own verification check catalog on its host.
 * Ordinary implementation and conflict resolution share this one choice.
 */
function implementationBrief(context: TaskRunContext): string {
  const { contractDrift, deps, task, worktree, instructions } = context
  const role = implementationRole(context)
  const input = {
    plan: deps.plan,
    task,
    worktree,
    instructions,
    checks: implementationChecks(context, role),
    toolCalling: deps.toolCalling,
  }
  const drift = (contractDrift && `\n\n${contractDrift}`) ?? ""
  if (role === "architect") {
    return `${architectTakeoverPacket(input)}${drift}`
  }
  return `${developBriefPacket(input)}${drift}`
}

/**
 * Where a failed implementation turn goes: a worker that reported failure, or a
 * terminal turn failure other than a content-filter block, escalates to one architect
 * owner; anything else spends a retry.
 */
interface WorkerReroute {
  route: "escalate" | "retry"
  evidence: string
  /** Set when the worker reported the approved plan contract itself as the blocker. */
  planBlocker?: true
  /** Set when the worker itself reported this failure, rather than failing to report. */
  reported?: true
  /** Set when the turn left nothing a further architect could start from. */
  stalled?: true
  /** Set when the implementer stands by work the review rejected: only the contract can decide between them. */
  disputed?: true
}

/**
 * Classify an implementation worker's reply. A FAILED report escalates, since
 * a worker that stopped has an issue to hand over rather than an attempt to
 * repeat, and a reply without a valid report retries.
 * Both ordinary implementation and conflict resolution route through this one
 * rule set so the blocker policy cannot drift between them.
 * @param reply The worker's raw reply text.
 * @param missingReportEvidence Evidence recorded when the reply has no valid report.
 * @returns The reroute, or undefined when the report claims success.
 */
function classifyWorkerReply(
  reply: string,
  missingReportEvidence: string,
): WorkerReroute | undefined {
  const report = parseDeveloperReport(reply)
  if (!report) {
    return { route: "retry", evidence: missingReportEvidence }
  }
  const detail = `${report.reason}\n${report.failed.join("\n")}`
  if (report.blocker === "plan") {
    return { route: "escalate", evidence: `Plan contract blocker: ${detail}`, planBlocker: true }
  }
  if (report.status === "FAILED") {
    return { route: "escalate", evidence: detail, reported: true }
  }
  return undefined
}

/**
 * Classify an implementation worker's thrown turn failure. Callers rethrow
 * stops and recoverable sessions first; what remains is a provider's content
 * filter, which a fresh developer may pass and so spends a retry like any
 * ordinary failure, or another terminal turn failure (a provider's rejection,
 * or a developer past its step limit), which escalates.
 * @param error The non-recoverable error the worker turn threw.
 * @param prefix The caller's evidence prefix naming the failed worker.
 */
function classifyWorkerError(error: unknown, prefix: string): WorkerReroute {
  let choice: "escalate" | "retry"
  if (error instanceof SessionTurnError && !(error instanceof SessionContentFilterError)) {
    choice = "escalate"
  } else {
    choice = "retry"
  }
  return {
    route: choice,
    evidence: `${prefix}: ${errorMessage(error)}`,
  }
}

function implementationRole(context: TaskRunContext): "developer" | "architect" {
  if (context.task.role === "architect" || context.tstate.architectTakenOver) {
    return "architect"
  }
  return "developer"
}

/**
 * The checks an implementation role's makina_verify session is bound to; its
 * packet names this same catalog, so the prompt never advertises a different one.
 * A developer gets the task tier it is accepted against, an architect the same
 * task tier plus the plan tier's broader proofs, which run only by name.
 */
function implementationChecks(context: TaskRunContext, role: "developer" | "architect"): Gate[] {
  const { deps, task } = context
  if (role === "architect") {
    return architectTaskChecks(deps.plan, task, deps.config)
  }
  return acceptanceChecks(task, deps.config)
}

/** What one implementation turn adds to its packet: the guidance, a session title's suffix and a stage note. */
interface DevelopOptions {
  readonly titleSuffix?: string
  readonly note?: string
  /** What the turn starts from; a conflict resolution's merge has no such state to name. */
  readonly workAtStart?: string
}

/** Why this turn is not the first: the architect's takeover, or the developer retry it spends. */
function implementationNote({ deps, tstate }: TaskRunContext): string | undefined {
  if (tstate.architectTakenOver) {
    return "takeover"
  }
  const failures = tstate.developerFailureCount ?? 0
  if (failures === 0) {
    return undefined
  }
  return `retry ${failures}/${deps.config.developerRetries}`
}

/** The task's work under its approved contract: a plan amendment or any edit changes it, a host status write does not. */
async function workIdentity({ checkpoint, deps, worktree }: TaskRunContext): Promise<string> {
  const content = await contentIdentity(worktree, deps.plan.relPath)
  return `${content}@${approvedPlanRef(checkpoint)}`
}

/** {@link workIdentity} taken around a role's turn, shown as a step of the task while it is read. */
async function implementationWork(
  context: TaskRunContext,
  step = "fingerprinting its checkout before its turn",
): Promise<string> {
  const { deps, task } = context
  await announceTaskStep(deps, task.id, step, "setup")
  return workIdentity(context)
}

/** A fresh implementation session for `role`, bound to the task's checkout and its verification. */
function spawnImplementationSession(
  context: TaskRunContext,
  role: "developer" | "architect",
  model: string,
  titles: { titleSuffix: string | undefined; note: string | undefined },
): Promise<string> {
  const { deps, task, worktree } = context
  const { config, invokingSessionID, plan } = deps
  const { titleSuffix, note } = titles
  return spawnTrackedSession(
    deps,
    {
      [PARENT_ID_KEY]: invokingSessionID,
      title: `${(role === "architect" && "Architect") || "Developer"}: ${task.file}${titleSuffix ?? ((role === "architect" && task.role !== "architect" && " — takeover") || "")}`,
      directory: worktree,
      permissions: implementationPermissions(role, plan, task),
      verification: implementationChecks(context, role),
      unrestrictedVerification: role === "architect",
      stepLimit: (role === "developer" && config.developerSteps) || undefined,
      model,
      // The signal the worker's turn is bound to, so a stop ends the spawn before the host creates a session.
      signal: deps.taskSignal,
    },
    { role, note, sink: runCardAgentSink(deps) },
  )
}

/** The label a role turn is reported under: "Architect" or "Developer". */
function roleTitle(role: "architect" | "developer"): string {
  if (role === "architect") {
    return "Architect"
  }
  return "Developer"
}

/** Persist implementation context; failed workers are retired before a fresh retry or architect takeover. */
async function developTask(
  context: TaskRunContext,
  prompt: string,
  { titleSuffix, note, workAtStart }: DevelopOptions = {},
): Promise<string> {
  const { deps, checkpoint, task, tstate } = context
  const { api, config, invokingSessionID, log, root } = deps
  const role = implementationRole(context)
  let stage: "architect" | "develop"
  if (role === "architect") {
    stage = "architect"
  } else {
    stage = "develop"
  }
  const model = resolvedRoleModel(config, role)
  const turnLabel = `${roleTitle(role)} turn on ${task.id}`
  if (!context.developed) {
    context.developed = true
    log(`task ${task.id}: developing in a ${role} subagent on ${model} — ${task.title}`)
  }
  tstate.stage = stage
  tstate.implementation = { role, report: "", workAtStart }
  await saveCheckpoint(root, checkpoint)
  const stageNote = note ?? implementationNote(context)
  await taskStage(deps, stage, { note: stageNote, model })
  context.developerSessionId ??= await spawnImplementationSession(context, role, model, {
    titleSuffix,
    note: stageNote,
  })
  const turn = await settled(
    promptAndExtract(
      api,
      context.developerSessionId,
      prompt,
      taskTurnOptions(deps, role, turnLabel),
    ),
  )
  // The session's finish, which sees no turn, reports how this one ended on the task's card.
  recordRoleTurn(context.developerSessionId, turn)
  if ("error" in turn) {
    throw turn.error
  }
  const reply = turn.value
  tstate.implementation.report = reply
  await saveCheckpoint(root, checkpoint)
  let choice2: "Architect" | "Developer"
  if (role === "architect") {
    choice2 = "Architect"
  } else {
    choice2 = "Developer"
  }
  await roleMilestone(
    api,
    invokingSessionID,
    `${choice2} ${task.id}:\n${excerpt(reply, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    {
      [CHILD_SESSION_ID_KEY]: context.developerSessionId,
      task: task.id,
      role,
      stage: "result",
    },
  )
  return reply
}

/** Clear the owned developer ID before best-effort removal so repeated cleanup is harmless. */
async function removeDeveloper(context: TaskRunContext): Promise<void> {
  if (!context.developerSessionId) {
    return
  }
  const sessionId = context.developerSessionId
  context.developerSessionId = undefined
  const { deps, task } = context
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id}: finishing its developer session.`,
    {
      stage: "finishing",
    },
  )
  await finishTrackedSession(context.deps, context.deps.invokingSessionID, sessionId)
}

/**
 * Move the task to its next implementation stage: persist the stage (and any
 * state the caller set beforehand) in the checkpoint before retiring the
 * current developer session, unless it stays for a correction, then announce the stage.
 */
async function enterTaskStage(
  state: TaskDriveState,
  stage: TaskDriveState["stage"],
  { keepSession = false }: { keepSession?: boolean } = {},
): Promise<void> {
  const { context } = state
  state.stage = stage
  context.tstate.stage = stage
  await saveCheckpoint(context.deps.root, context.checkpoint)
  if (!keepSession) {
    await removeDeveloper(context)
  }
  await taskStage(context.deps, stage)
}

/** Architect implementation keeps its authority; a developer is confined to its task's touches. */
function implementationPermissions(role: string, plan: Plan, task: Task): PermissionRule[] {
  if (role === "architect") {
    return implementingArchitectRules()
  }
  return developerRules(plan, task)
}

export type { WorkerReroute }
export {
  classifyWorkerError,
  classifyWorkerReply,
  developTask,
  enterTaskStage,
  implementationBrief,
  implementationRole,
  implementationWork,
  removeDeveloper,
  workIdentity,
}
