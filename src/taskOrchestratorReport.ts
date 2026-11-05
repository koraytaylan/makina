/** Task orchestrator stage announcements and the final report of a task's verified outcome. */
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { CHILD_SESSION_ID_KEY } from "./externalKeys.ts"
import { forwardActivityWarnings, roleMilestone, taskSessionTitle } from "./sessionActivity.ts"
import type { TaskOrchestrator } from "./taskOrchestratorTypes.ts"

/** Advertise the current task stage both in the subagent list and to the main coordinator. */
async function orchestratorStage(task: TaskOrchestrator, stage: string): Promise<void> {
  await taskSessionTitle(
    task.api,
    task.parentId,
    task.id,
    `Task orchestrator: ${task.file ?? task.slug} — ${stage} · ${task.spawn.model}`,
  )
  await roleMilestone(task.api, task.parentId, `Task ${task.slug}: ${stage}.`, {
    [CHILD_SESSION_ID_KEY]: task.id,
    task: task.slug,
    role: "orchestrator",
    stage,
  })
}

/** Terminal stage label: a stopped task is resumable, never reported as failed. */
function outcomeStage(outcome: { ok: boolean; stopped?: boolean }): "done" | "failed" | "stopped" {
  if (outcome.ok) {
    return "done"
  }
  if (outcome.stopped) {
    return "stopped"
  }
  return "failed"
}

/** Report the actual task outcome and the active orchestrator's own final reply, not a new relay turn. */
async function finishTaskOrchestrator(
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
    `Task ${task.slug} ${stage}: ${outcome.detail}\n${excerpt(summary, MAX_ROLE_SUMMARY_CHARACTERS)}${(warnings.length > 0 && `\nTask activity warning(s): ${warnings.join("; ")}`) || ""}`,
    { [CHILD_SESSION_ID_KEY]: task.id, task: task.slug, role: "orchestrator", stage },
  )
}

export { finishTaskOrchestrator, orchestratorStage, outcomeStage }
