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
  taskSessionTitle,
} from "./sessions.ts"

const MAX_INSTRUCTIONS_CHARACTERS = 4000
const FENCED_JSON = /^```(?:json)?\s*([\s\S]*?)\s*```$/u

/** One task's coordinating conversation; the host enforces lifecycle and delegates on its behalf. */
export interface TaskOrchestrator {
  api: SessionApi
  id: string
  parentId: string
  slug: string
  brief: string
  spawn: SpawnOptions
  architectModel: string
  turns: PromptOptions
}

/** Advertise the current task stage both in the subagent list and to the main coordinator. */
export async function orchestratorStage(task: TaskOrchestrator, stage: string): Promise<void> {
  await taskSessionTitle(task.api, task.parentId, task.id, `${task.slug} — ${stage}`)
  await roleMilestone(task.api, task.parentId, `Task ${task.slug}: ${stage}.`, {
    childSessionID: task.id,
    task: task.slug,
    role: "orchestrator",
    stage,
  })
}

interface Delegation {
  role: string
  instructions: string
}

function delegation(text: string, allowed: string[]): Delegation | undefined {
  try {
    const value = JSON.parse(FENCED_JSON.exec(text.trim())?.[1] ?? text) as Delegation
    if (!value) {
      return undefined
    }
    if (
      !allowed.includes(value.role) ||
      typeof value.instructions !== "string" ||
      value.instructions.length > MAX_INSTRUCTIONS_CHARACTERS
    ) {
      return undefined
    }
    return { role: value.role, instructions: value.instructions }
  } catch {
    return undefined
  }
}

async function requestDelegation(
  task: TaskOrchestrator,
  role: string,
  packet: string,
  consult: boolean,
): Promise<Delegation> {
  const allowed = consult ? [role, "architect"] : [role]
  const prompt = `You are the task orchestrator for ${task.slug}, reporting to the main chat; coordinate only this approved task, never implement or approve it yourself.
The host spawns your requested role as your child, on its configured model, and enforces gates, independent reviews, retry caps, commits, and serialized landings; do not use native subagents, edit files, run commands, or bypass this protocol.
Choose ${role}${consult ? " or request one read-only architect consultation first if architecture guidance is needed" : " now"}; keep instructions specific to the approved task and the evidence below.
Reply ONLY with JSON: {"role":"${role}","instructions":"your focused delegation instructions"}; allowed roles: ${allowed.join(", ")}.

# Required delegate
${role}

# Approved task context
${task.brief}

# Current role packet and evidence
${packet}`
  const first = await promptAndExtract(task.api, task.id, prompt, task.turns)
  const parsed = delegation(first, allowed)
  if (parsed) {
    return parsed
  }
  const retry = await promptAndExtract(
    task.api,
    task.id,
    `Invalid task delegation; reply ONLY with JSON containing role (${allowed.join(" or ")}) and instructions (string, at most ${MAX_INSTRUCTIONS_CHARACTERS} characters).`,
    task.turns,
  )
  const corrected = delegation(retry, allowed)
  if (!corrected) {
    throw new Error(`task ${task.slug}: orchestrator produced no valid ${role} delegation`)
  }
  return corrected
}

/** Request a nested worker, optionally preceded by one bounded, read-only architect consultation. */
export async function delegateTaskRole(
  task: TaskOrchestrator,
  role: "developer" | "reviewer",
  packet: string,
): Promise<string> {
  let request = await requestDelegation(task, role, packet, role === "developer")
  if (request.role === "architect") {
    const advice = await consultArchitect(task, request.instructions)
    request = await requestDelegation(
      task,
      role,
      `${packet}\n\nArchitect guidance:\n${advice}`,
      false,
    )
  }
  return `${packet}\n\n# Task orchestrator delegation\n${request.instructions}`
}

async function consultArchitect(task: TaskOrchestrator, question: string): Promise<string> {
  const id = await spawnSession(task.api, {
    ...task.spawn,
    parentID: task.id,
    title: `${task.slug} — architect`,
    model: task.architectModel,
    permissions: task.spawn.permissions.filter(
      (rule) => !(rule.action === "shell" && rule.resource === "*"),
    ),
  })
  try {
    const reply = await promptAndExtract(
      task.api,
      id,
      `You are a read-only task architect advising the task orchestrator; do not implement, edit, approve, or spawn agents.\n\n${task.brief}\n\nQuestion:\n${question}`,
      task.turns,
    )
    const advice = reply.slice(0, MAX_INSTRUCTIONS_CHARACTERS)
    await roleMilestone(task.api, task.id, `Architect guidance:\n${advice}`, {
      childSessionID: id,
      task: task.slug,
      role: "architect",
      stage: "result",
    })
    return advice
  } finally {
    await finishRoleSession(task.api, task.id, id)
  }
}

/** Report the host-verified outcome upwards, retaining transcripts even if summary generation fails. */
export async function finishTaskOrchestrator(
  task: TaskOrchestrator,
  outcome: { ok: boolean; detail: string },
): Promise<void> {
  const stage = outcome.ok ? "done" : "failed"
  await orchestratorStage(task, stage)
  let summary: string
  try {
    summary = await promptAndExtract(
      task.api,
      task.id,
      `Task orchestration finished: ${stage}. Host-verified outcome: ${outcome.detail}\nReport concisely upwards: work completed, proof/review results, and any blocker; do not start further work or claim a different outcome.`,
      task.turns,
    )
  } catch (error) {
    summary = `Orchestrator summary unavailable: ${errorMessage(error)}`
  }
  await finishRoleSession(task.api, task.parentId, task.id)
  const warnings = forwardActivityWarnings(task.api, task.id, task.parentId)
  await roleMilestone(
    task.api,
    task.parentId,
    `Task ${task.slug} ${stage}: ${outcome.detail}\n${summary.slice(0, MAX_INSTRUCTIONS_CHARACTERS)}${warnings.length > 0 ? `\nTask activity warning(s): ${warnings.join("; ")}` : ""}`,
    { childSessionID: task.id, task: task.slug, role: "orchestrator", stage },
  )
}
