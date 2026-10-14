import type { CommandInvocation } from "@opencode/plugin/promise/command"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { repairCommandPrefixPattern } from "./patterns.ts"
import { repairPacket } from "./prompts.ts"
import {
  admitSessionPrompt,
  awaitSessionReply,
  finishRoleSession,
  parseModelRef,
  type SessionApi,
  selectedSessionModel,
  spawnSession,
} from "./sessions.ts"

interface RepairRun {
  child?: string
  text: string
  admissionId: string
  busy: boolean
  admitted: boolean
  cancellation: AbortController
  retries: number
  backoffMs: number
}

/** Visible developer-role repair sessions, bound to their invoking conversation until feedback is consumed. */
export class RepairAgents {
  private readonly runs = new Map<string, RepairRun>()
  private readonly api: SessionApi
  private readonly modelExists: (model: string, root: string) => Promise<boolean>
  private readonly shutdown = new AbortController()

  constructor(api: SessionApi, modelExists: (model: string, root: string) => Promise<boolean>) {
    this.api = api
    this.modelExists = modelExists
  }

  /** Spawn and admit work, then hand the parent coordination only; never wait inside the command. */
  async start(root: string, input: CommandInvocation): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    if (this.runs.has(input.sessionID))
      throw new Error("refused: a repair subagent is already pending in this conversation")
    const run: RepairRun = {
      text: "",
      admissionId: `msg_${crypto.randomUUID()}`,
      busy: false,
      admitted: false,
      cancellation: new AbortController(),
      retries: 0,
      backoffMs: 0,
    }
    this.runs.set(input.sessionID, run)
    try {
      await this.spawn(root, input, run)
      run.cancellation.signal.throwIfAborted()
      await admitSessionPrompt(this.api, {
        ...input.prompt,
        sessionID: run.child ?? "",
        id: run.admissionId,
        text: run.text,
        delivery: "steer",
      })
      run.admitted = true
      await admitSessionPrompt(this.api, {
        sessionID: input.sessionID,
        delivery: input.delivery ?? "steer",
        text: `A developer-role Makina repair subagent has been spawned (${run.child}). Tell the user that it is investigating and repairing the requested records and that you will update them based on its feedback, then call makina_repair_feedback exactly once to await its result. Do not investigate, repair, spawn alternative workers, or start implementation yourself; the subagent owns the repair and verification. Relay its actual findings, verified changes, checks, and any remaining blockers after the tool completes; a failed or blocked result is not success.`,
      })
    } catch (error) {
      await this.cancel(input.sessionID)
      throw error
    }
  }

  private async spawn(root: string, input: CommandInvocation, run: RepairRun): Promise<void> {
    const config = parseFactoryConfig(await readFactoryConfigText(root))
    const model = config.models.developer || (await selectedSessionModel(this.api, input.sessionID))
    parseModelRef(model)
    if (!(await this.modelExists(model, root)))
      throw new Error(
        `refused: developer model ${model} is unavailable; fix the developer override or main-chat selection`,
      )
    run.retries = config.agentRetries
    run.backoffMs = config.agentRetryBackoffMs
    const instructions = (input.prompt.text ?? "")
      .trim()
      .replace(repairCommandPrefixPattern, "")
      .trim()
    run.text = `${input.prompt.text ?? ""}\n\n${repairPacket({ root, instructions })}`
    run.cancellation.signal.throwIfAborted()
    run.child = await spawnSession(this.api, {
      parentID: input.sessionID,
      title: "Developer: Makina repair",
      directory: root,
      agent: "build",
      model,
      startedMessage: `A developer-role repair subagent has been spawned on ${model}; this conversation will update you based on its feedback.`,
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: `${root}/docs/plans/**`, effect: "allow" },
        { action: "makina_repair", resource: "*", effect: "allow" },
        ...["makina_implement", "makina_task", "makina_repair_feedback", "subagent"].map(
          (action) => ({ action, resource: "*", effect: "deny" }),
        ),
        ...[
          "push",
          "stash",
          "reset",
          "clean",
          "checkout",
          "switch",
          "merge",
          "branch",
          "worktree",
          "rebase",
          "cherry-pick",
          "revert",
        ].map((command) => ({ action: "shell", resource: `git ${command}*`, effect: "deny" })),
      ],
    })
    if (run.cancellation.signal.aborted) {
      await finishRoleSession(this.api, input.sessionID, run.child)
      run.child = undefined
      run.cancellation.signal.throwIfAborted()
    }
  }

  /** Return only the invoking parent's child result, retaining its transcript and disposing its scratch space. */
  async feedback(parentId: string, signal: AbortSignal): Promise<string> {
    const run = this.runs.get(parentId)
    if (!(run?.child && run.admitted))
      throw new Error("refused: this conversation has no admitted repair subagent")
    if (run.busy) throw new Error("refused: repair feedback is already being awaited")
    run.busy = true
    try {
      return await awaitSessionReply(
        this.api,
        run.child,
        { text: run.text, id: run.admissionId },
        {
          retries: run.retries,
          backoffMs: run.backoffMs,
          signal: AbortSignal.any([signal, run.cancellation.signal]),
        },
      )
    } finally {
      await this.cancel(parentId)
    }
  }

  private async cancel(parentId: string): Promise<void> {
    const run = this.runs.get(parentId)
    if (!run) return
    run.cancellation.abort()
    if (run.child) await finishRoleSession(this.api, parentId, run.child)
    this.runs.delete(parentId)
  }

  /** Stop pending repairs on plugin unload, including workers awaiting parent feedback. */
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
