import { errorMessage } from "./errorMessage.ts"
import {
  finishRoleSession,
  forwardActivityWarnings,
  type PromptOptions,
  promptAndExtract,
  roleMilestone,
  type SessionApi,
  type SpawnOptions,
  spawnSession,
  taskRoleApi,
  taskSessionTitle,
} from "./sessions.ts"
import type { Gate } from "./types.ts"
import { architectVerificationRules } from "./verification.ts"

/** Bound supplemental coordinator instructions and role summaries independently of task duration. */
export const TASK_INSTRUCTIONS_LIMIT = 4000
const MAX_INSTRUCTIONS_CHARACTERS = TASK_INSTRUCTIONS_LIMIT
const REGISTRY_KEY = Symbol.for("opencode-makina.active-task-orchestrators")

/** An active task conversation that drives its own scoped tools and owns its role children. */
export interface TaskOrchestrator {
  api: SessionApi
  id: string
  parentId: string
  slug: string
  /** Numbered task filename stem; absent only in live bindings created before a plugin reload. */
  file?: string
  brief: string
  worktree: string
  spawn: SpawnOptions
  architectModel: string
  /** Configured gates available without worker scope restrictions during architect diagnostics. */
  architectGates?: Gate[]
  turns: PromptOptions
  /** Repair coordinators reuse the scoped driver with a workflow-specific contract. */
  protocol?: string
}

/** Host-verified state returned after one task-orchestrator tool call. */
export interface TaskProgress {
  stage: "develop" | "architect" | "gate" | "review" | "land" | "done" | "failed"
  done: boolean
  evidence: string
  outcome?: { ok: boolean; detail: string }
}

/** The task's host-owned state machine; only its bound orchestrator may advance it. */
export interface TaskDriver {
  initial: TaskProgress
  advance: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
  /** Optional repair takeover; ordinary implementation tasks retain their read-only consultation. */
  escalate?: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
}

interface ActiveTask {
  task: TaskOrchestrator
  driver: TaskDriver
  progress: TaskProgress
  busy: boolean
  consulted: boolean
  controller: AbortController
  pending?: Promise<TaskProgress>
}

// Root-location plugin instances and hot reloads must share the same live task bindings.
function activeTasks(): Map<string, ActiveTask> {
  const host = globalThis as typeof globalThis & Record<symbol, Map<string, ActiveTask> | undefined>
  const entries = host[REGISTRY_KEY] ?? new Map<string, ActiveTask>()
  host[REGISTRY_KEY] = entries
  return entries
}

/**
 * Execute only the calling orchestrator's next step; there is no caller-supplied target or phase.
 * The action observes the tool call's own signal, the binding's lifetime and the coordinator's
 * run signal (`turns.signal`), so a run stop cancels in-flight prompts and gates even when the
 * host cannot interrupt the coordinator's tool call.
 */
export async function executeTaskAction(
  sessionId: string,
  input: unknown,
  signal: AbortSignal,
): Promise<TaskProgress> {
  const entry = activeTasks().get(sessionId)
  if (!entry) throw new Error("refused: this session is not an active task orchestrator")
  const request = taskRequest(input)
  if (entry.busy) throw new Error("refused: this task already has an action in flight")
  if (entry.progress.done) return entry.progress
  const signals = [signal, entry.controller.signal, entry.task.turns.signal].filter(
    (candidate): candidate is AbortSignal => candidate !== undefined,
  )
  for (const candidate of signals) candidate.throwIfAborted()
  entry.busy = true
  const pending = performTaskAction(entry, request, AbortSignal.any(signals))
  entry.pending = pending
  try {
    return await pending
  } finally {
    entry.busy = false
  }
}

function taskRequest(input: unknown): { action: "advance" | "architect"; instructions: string } {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => key !== "action" && key !== "instructions")
  ) {
    throw new Error("refused: task requests accept only action and instructions")
  }
  const request = (input ?? {}) as { action?: unknown; instructions?: unknown }
  if (request.action !== "advance" && request.action !== "architect") {
    throw new Error("refused: task action must be advance or architect")
  }
  const instructions = request.instructions ?? ""
  if (typeof instructions !== "string" || instructions.length > MAX_INSTRUCTIONS_CHARACTERS) {
    throw new Error("refused: task instructions must be a string of at most 4000 characters")
  }
  return { action: request.action, instructions }
}

async function performTaskAction(
  entry: ActiveTask,
  request: ReturnType<typeof taskRequest>,
  signal: AbortSignal,
): Promise<TaskProgress> {
  if (request.action === "architect") {
    if (entry.driver.escalate) {
      const progress = await entry.driver.escalate(request.instructions, signal)
      entry.progress = progress
      return progress
    }
    if (entry.progress.stage !== "develop" || entry.consulted) {
      throw new Error("refused: one architect consultation is allowed before each developer pass")
    }
    entry.consulted = true
    const evidence = await consultArchitect(entry.task, request.instructions, signal)
    return { ...entry.progress, evidence }
  }
  const progress = await entry.driver.advance(request.instructions, signal)
  entry.progress = progress
  entry.consulted = false
  return progress
}

/** Keep the orchestrator's model/tool loop alive for the entire task, adopting only verified results. */
export async function driveTaskOrchestrator(
  task: TaskOrchestrator,
  driver: TaskDriver,
): Promise<{ outcome: { ok: boolean; detail: string }; summary: string }> {
  const entries = activeTasks()
  if (entries.has(task.id)) throw new Error("refused: task orchestrator is already bound")
  const entry: ActiveTask = {
    task,
    driver,
    progress: driver.initial,
    busy: false,
    consulted: false,
    controller: new AbortController(),
  }
  entries.set(task.id, entry)
  try {
    return await driveBoundTask(entry)
  } finally {
    entry.controller.abort()
    try {
      await finishRoleSession(task.api, task.parentId, task.id)
    } finally {
      // Cancellation must settle the tool's host work before its binding or checkout can be released.
      await entry.pending?.catch(() => undefined)
      entries.delete(task.id)
    }
  }
}

async function driveBoundTask(entry: ActiveTask) {
  const { task } = entry
  const prompt =
    task.protocol ??
    `You are the task orchestrator for ${task.slug}, reporting to the main chat; own this task from start to finish in this conversation.
Call makina_task with action="advance" to run the next host-authorized stage, then read its evidence and call it again until done=true; remain in this model/tool loop and do not end your turn before a terminal result.
The tool spawns and awaits YOUR developer/reviewer children, runs gates, and lands accepted work; the main chat only schedules tasks and waits for your final report.
Before a developer pass, optionally call makina_task with action="architect" and a focused question for one read-only architecture consultation.
When a developer fails, read its reason, attempted approaches, and failed checks; include that evidence and a specific corrective direction in instructions for the fresh developer, never blindly repeat the previous request.
The host retains and forwards the complete failure history on every retry; stage="architect" means action="advance" delegates implementation directly to the assigned architect (from the start for architect-owned packets, immediately for reported plan/authority blockers, repeated/deadline gate failures or exhausted review delivery, or after developer retries for takeover), who must address the task itself rather than advise or spawn another developer. Architect authority permits in-scope resolution, never silent plan amendments, model substitution, self-approval or gate bypass; a genuinely contradictory contract must stop with evidence for authorized stopped-run repair.
Use instructions to focus each role on the approved packet and actual findings; never implement, edit, run shell commands, spawn native subagents, or claim acceptance yourself.
After done=true, report the verified outcome concisely upwards and stop; do not rerun a terminal task.

# Initial stage
${entry.progress.stage}

# Initial evidence
${entry.progress.evidence}

# Approved task context
${task.brief}`
  let summary: string
  try {
    summary = await promptAndExtract(task.api, task.id, prompt, task.turns)
    if (!entry.progress.done) {
      summary = await promptAndExtract(
        task.api,
        task.id,
        `Your task is still at ${entry.progress.stage}, not finished; continue calling makina_task(action="advance") until done=true, then report its verified outcome.`,
        { ...task.turns, attachments: undefined },
      )
    }
  } catch (error) {
    if (!entry.progress.done) throw error
    summary = `Orchestrator summary unavailable: ${errorMessage(error)}`
  }
  if (!(entry.progress.done && entry.progress.outcome)) {
    throw new Error(
      `task ${task.slug}: orchestrator ended before its task reached a verified terminal state`,
    )
  }
  return { outcome: entry.progress.outcome, summary }
}

/** Advertise the current task stage both in the subagent list and to the main coordinator. */
export async function orchestratorStage(task: TaskOrchestrator, stage: string): Promise<void> {
  await taskSessionTitle(
    task.api,
    task.parentId,
    task.id,
    `Task orchestrator: ${task.file ?? task.slug} — ${stage} · ${task.spawn.model}`,
  )
  await roleMilestone(task.api, task.parentId, `Task ${task.slug}: ${stage}.`, {
    childSessionID: task.id,
    task: task.slug,
    role: "orchestrator",
    stage,
  })
}

async function consultArchitect(
  task: TaskOrchestrator,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  const api = taskRoleApi(task.api, task.id)
  const id = await spawnSession(api, {
    ...task.spawn,
    parentID: task.id,
    directory: task.worktree,
    title: `Architect: ${task.file ?? task.slug}`,
    model: task.architectModel,
    verification: task.architectGates ?? [],
    unrestrictedVerification: true,
    permissions: architectVerificationRules(),
  })
  try {
    const reply = await promptAndExtract(
      api,
      id,
      `You are a read-only task architect advising the task orchestrator; do not implement, edit, approve, or spawn agents; you are exempt from worker verification restrictions and may run bounded shell diagnostics or heavy checks when needed, preserving host-owned Git and plan-record boundaries.\n\n${task.brief}\n\nQuestion:\n${question}`,
      { ...task.turns, signal },
    )
    const advice = reply.slice(0, MAX_INSTRUCTIONS_CHARACTERS)
    return advice
  } finally {
    await finishRoleSession(api, task.id, id)
  }
}

/** Terminal stage label: a stopped task is resumable, never reported as failed. */
function outcomeStage(outcome: { ok: boolean; stopped?: boolean }): "done" | "failed" | "stopped" {
  if (outcome.ok) return "done"
  if (outcome.stopped) return "stopped"
  return "failed"
}

/** Report the actual task outcome and the active orchestrator's own final reply, not a new relay turn. */
export async function finishTaskOrchestrator(
  task: TaskOrchestrator,
  outcome: { ok: boolean; detail: string; stopped?: boolean },
  summary: string,
): Promise<void> {
  const stage = outcomeStage(outcome)
  await orchestratorStage(task, stage)
  const warnings = forwardActivityWarnings(task.api, task.id, task.parentId)
  await roleMilestone(
    task.api,
    task.parentId,
    `Task ${task.slug} ${stage}: ${outcome.detail}\n${summary.slice(0, MAX_INSTRUCTIONS_CHARACTERS)}${warnings.length > 0 ? `\nTask activity warning(s): ${warnings.join("; ")}` : ""}`,
    { childSessionID: task.id, task: task.slug, role: "orchestrator", stage },
  )
}
