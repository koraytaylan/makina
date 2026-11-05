import type { ToolContext, Info as ToolInfo } from "@opencode/plugin/promise/tool"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import type { MakinaTool } from "../src/pluginContract.ts"
import type { TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { runTaskModel } from "./taskModel.ts"

/** Task-orchestrator sessions: each admitted turn runs the task model against the registered task tool. */
export class TaskActors {
  private readonly turns = new Map<string, Promise<void>>()
  private readonly signals = new Map<string, AbortController>()

  private readonly taskTool: () => ToolInfo | MakinaTool | undefined

  constructor(taskTool: () => ToolInfo | MakinaTool | undefined) {
    this.taskTool = taskTool
  }

  admit(sessionId: string, text: string, id: string, messages: unknown[]): Promise<unknown> {
    messages.push({ id, type: "user", content: [{ type: "text", text }] })
    const controller = new AbortController()
    this.signals.set(sessionId, controller)
    const turn = runTaskModel({
      sessionId,
      prompt: text,
      signal: controller.signal,
      invoke: (owner, request, signal) => this.invoke(owner, request, signal),
    }).then((reply) => {
      messages.push({
        id: `${id}-reply`,
        type: "assistant",
        content: [{ type: "text", text: reply }],
      })
    })
    this.turns.set(sessionId, turn)
    return Promise.resolve({ id })
  }

  turn(sessionId: string): Promise<unknown> {
    return this.turns.get(sessionId) ?? Promise.resolve(undefined)
  }

  abort(sessionId: string): void {
    this.signals.get(sessionId)?.abort()
  }

  private async invoke(
    sessionId: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<TaskProgress> {
    const tool = this.taskTool()
    if (!tool) {
      throw new Error("task tool is not registered")
    }
    const result = await tool.execute(input, {
      [SESSION_ID_FIELD]: sessionId,
      signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    if (typeof result.content !== "string") {
      throw new Error("expected task progress")
    }
    return JSON.parse(result.content) as TaskProgress
  }
}
