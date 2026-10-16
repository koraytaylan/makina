import type { CommandInvocation } from "@opencode/plugin/promise/command"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { repairCommandPrefixPattern } from "./patterns.ts"
import { repairPacket } from "./prompts.ts"
import { RepairDriver, type RepairRole, repairPermissions } from "./repairDriver.ts"
import {
  admitSessionPrompt,
  finishRoleSession,
  type SessionApi,
  type SpawnOptions,
  selectedSessionModel,
  spawnSession,
} from "./sessions.ts"
import { driveTaskOrchestrator, type TaskOrchestrator } from "./taskOrchestrator.ts"
import type { FactoryConfig } from "./types.ts"

interface RepairRun {
  child?: string
  busy: boolean
  cancellation: AbortController
  root: string
  prompt: CommandInvocation["prompt"]
  brief: string
  config?: FactoryConfig
  models?: Record<RepairRole, string>
  spawn?: SpawnOptions
  driver?: RepairDriver
}

const ROLES = ["orchestrator", "architect"] as const

/** Visible repair orchestrators, with host-owned nested roles and independent acceptance. */
export class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  private readonly api: SessionApi
  private readonly modelExists: (model: string, root: string) => Promise<boolean>
  private readonly shutdown = new AbortController()

  constructor(api: SessionApi, modelExists: (model: string, root: string) => Promise<boolean>) {
    this.api = api
    this.modelExists = modelExists
  }

  /** Spawn the coordinator and return promptly; the parent feedback tool owns its execution lifetime. */
  async start(root: string, input: CommandInvocation): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    if (this.runs.has(input.sessionID))
      throw new Error("refused: a repair subagent is already pending in this conversation")
    const run: RepairRun = {
      root,
      prompt: input.prompt,
      brief: "",
      busy: false,
      cancellation: new AbortController(),
    }
    this.runs.set(input.sessionID, run)
    try {
      await this.spawn(input.sessionID, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.api, {
        ...input.prompt,
        sessionID: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `${input.prompt.text ?? ""}\n\nA Makina repair orchestrator has been spawned (${run.child}); it will delegate repairs to an architect and obtain independent read-only validation from another architect. Tell the user that you will update them based on this workflow's verified feedback, then call makina_repair_feedback exactly once. Do not investigate, repair, spawn alternative workers, or start implementation yourself. Relay the host-verified outcome and remaining blockers after the tool completes; an orchestrator or worker's unsupported success claim is not acceptance. Explain plainly whether implementation can continue; do not present partial fixes as success or make the user manage checkpoints, saved baselines, or recovery internals.`,
      })
    } catch (error) {
      await this.cancel(input.sessionID)
      throw error
    }
  }

  private async spawn(parentId: string, run: RepairRun): Promise<void> {
    const config = parseFactoryConfig(await readFactoryConfigText(run.root))
    const inherited = ROLES.some((role) => !config.models[role])
      ? await selectedSessionModel(this.api, parentId)
      : ""
    const selected = Object.fromEntries(
      ROLES.map((role) => [role, config.models[role] || inherited]),
    ) as Record<(typeof ROLES)[number], string>
    const models: Record<RepairRole, string> = {
      ...selected,
      reviewer: selected.architect,
    }
    await Promise.all(
      ROLES.map(async (role) => {
        if (!(await this.modelExists(models[role], run.root)))
          throw new Error(
            `refused: ${role} model ${models[role]} is unavailable; fix its override or main-chat selection`,
          )
      }),
    )
    run.config = config
    run.models = models
    const instructions = (run.prompt.text ?? "")
      .trim()
      .replace(repairCommandPrefixPattern, "")
      .trim()
    run.brief = `${run.prompt.text ?? ""}\n\n${repairPacket({ root: run.root, instructions })}`
    run.spawn = {
      parentID: parentId,
      title: "Repair orchestrator: Makina repair",
      directory: run.root,
      agent: "build",
      model: models.orchestrator,
      permissions: repairPermissions("orchestrator"),
      startedMessage:
        "A repair orchestrator has been spawned; an architect will repair the targeted plans and another architect will independently review them; this conversation will update you based on verified feedback.",
    }
    run.cancellation.signal.throwIfAborted()
    run.child = await spawnSession(this.api, run.spawn)
    if (run.cancellation.signal.aborted) {
      await finishRoleSession(this.api, parentId, run.child)
      run.child = undefined
      run.cancellation.signal.throwIfAborted()
    }
  }

  /** Drive the scoped orchestration loop; only host-verified reviewer acceptance can return success. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    if (!(run?.child && run.config && run.models && run.spawn))
      throw new Error("refused: this conversation has no admitted repair subagent")
    if (run.busy) throw new Error("refused: repair feedback is already being awaited")
    run.busy = true
    const turns = {
      retries: run.config.agentRetries,
      backoffMs: run.config.agentRetryBackoffMs,
      signal: AbortSignal.any([signal, run.cancellation.signal]),
      attachments: {
        files: run.prompt.files,
        skills: run.prompt.skills,
        agents: run.prompt.agents,
      },
    }
    const task: TaskOrchestrator = {
      api: this.api,
      id: run.child,
      parentId,
      slug: "Makina repair",
      brief: run.brief,
      worktree: run.root,
      spawn: run.spawn,
      architectModel: run.models.architect,
      turns,
      protocol: repairOrchestration(run.prompt.text ?? "", run.brief),
    }
    run.driver = new RepairDriver({
      api: this.api,
      root: run.root,
      parentId: run.child,
      brief: run.brief,
      config: run.config,
      models: run.models,
      turns,
      modelExists: this.modelExists,
    })
    try {
      const result = await driveTaskOrchestrator(task, run.driver)
      if (!result.outcome.ok) throw new Error(result.outcome.detail)
      return `${result.outcome.detail}\n${result.summary}`
    } finally {
      await this.cancel(parentId)
    }
  }

  private async cancel(parentId: string): Promise<void> {
    const run = this.runs.get(parentId)
    if (!run) return
    run.cancellation.abort()
    await run.driver?.dispose()
    if (run.child) await finishRoleSession(this.api, parentId, run.child)
    this.runs.delete(parentId)
  }

  /** Stop coordinators and every nested role on plugin unload, retaining all transcripts. */
  async dispose(): Promise<void> {
    this.shutdown.abort()
    const results = await Promise.allSettled([...this.runs.keys()].map((id) => this.cancel(id)))
    const failures = results.filter((result) => result.status === "rejected")
    if (failures.length)
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        "repair subagent cleanup failed",
      )
  }
}

function repairOrchestration(original: string, brief: string): string {
  return `${original}\n\nYou are the Makina repair orchestrator, reporting to the main chat; own the targeted repair from diagnosis to independently verified closure.
Call makina_task(action="advance", instructions="focused direction") to run the next host-authorized stage; stay in this model/tool loop until done=true. Follow the returned stage, never the number of calls: stage="architect" spawns a repair architect, stage="review" spawns a fresh independent read-only review architect; a rejected or malformed repair report stays at architect and is NOT an independent review. Never claim review or resumability from a worker's COMPLETE report.
Read every worker report, failed proof, and reviewer finding and use them to guide the next architect pass; never blindly retry or delegate to developers. Architect repair/review passes are bounded by integration_review_iterations.
If the repair is deadlocked or out of control, call makina_task(action="architect", instructions="root cause, failed approaches, and what must change") to redirect the next architect repair pass; it still requires a fresh independent review architect afterward.
The host owns role spawning, retry budgets, scope boundaries, and acceptance; never edit, run shell commands, call lifecycle recovery directly, spawn native subagents, or claim success yourself.
Only a terminal host result with outcome.ok=true means the targeted plans were repaired; if blocked, relay the concrete evidence and never fabricate completion or weaken requirements.
After done=true, report the verified outcome, changes/commits, actual proofs, review result, and any blockers, then stop without starting implementation.

# Initial stage
architect

# Worker repair protocol (reference only; delegate this checklist, do not execute it yourself)
${brief}`
}
