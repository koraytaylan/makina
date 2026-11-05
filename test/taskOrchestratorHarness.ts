import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { commitAll } from "../src/gitTree.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import type { SessionApi } from "../src/sessions.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import type { TaskDriver, TaskOrchestrator, TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { initTestRepository } from "./execution.ts"
import { recordTurn, retainingSessionApi } from "./sessionApi.ts"

function taskFor(api: SessionApi): TaskOrchestrator {
  return {
    api,
    id: "orchestrator",
    parentId: "main",
    slug: "add-result",
    file: "0101-add-result",
    brief: "Approved task and proof; work only in /owned/worktree.",
    worktree: "/owned/worktree",
    spawn: {
      [PARENT_ID_KEY]: "main",
      title: "Task orchestrator: 0101-add-result",
      directory: "/stable/repository",
      model: "test/main#high",
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "makina_task", resource: "*", effect: "allow" },
      ],
    },
    architectModel: "test/architect",
    toolCalling: "code-mode",
    turns: { retries: 0, backoffMs: 0 },
  }
}
/** A grace short enough to expire inside one test, long enough to follow the terminal outcome. */
export const SHORT_SUMMARY_GRACE_MS = 20

export const COMPLETE = {
  stage: "done",
  done: true,
  evidence: "gates passed; independent review accepted; landed as abc",
  outcome: { ok: true, detail: "landed as abc" },
} satisfies TaskProgress

/** A real committed checkout, so read-only consultation snapshots observe actual Git state. */
export async function repository(scratchDirectory: () => Promise<string>): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root, "task")
  await writeFile(join(root, "README.md"), "# task\n")
  await commitAll(root, "chore: seed task checkout")
  return root
}

export function fixture(
  model: (text: string, sessionId: string) => Promise<string> | string,
  worktree = "/owned/worktree",
) {
  const prompts: Array<{ [SESSION_ID_FIELD]: string; text: string }> = []
  const created: Record<string, unknown>[] = []
  const notices: Record<string, unknown>[] = []
  const titles: Array<{ [SESSION_ID_FIELD]: string; title: string }> = []
  const interrupted: string[] = []
  const messages = new Map<string, TranscriptMessage[]>()
  const api = retainingSessionApi(worktree, {
    create: (input) => {
      created.push(input as unknown as Record<string, unknown>)
      return Promise.resolve({ id: "architect" })
    },
    prompt: async (input) => {
      prompts.push(input)
      const reply = await model(input.text, input.sessionID)
      const turns = messages.get(input.sessionID) ?? []
      recordTurn(turns, input, reply)
      messages.set(input.sessionID, turns)
      return { id: input.id }
    },
    context: ({ sessionID }) => Promise.resolve(messages.get(sessionID) ?? []),
    synthetic: (input) => {
      notices.push(input)
      return Promise.resolve()
    },
    update: (input) => {
      titles.push(input)
      return Promise.resolve()
    },
    interrupt: ({ sessionID }) => {
      interrupted.push(sessionID)
      return Promise.resolve()
    },
  })
  const task = { ...taskFor(api), worktree }
  return { task, api, prompts, created, notices, titles, interrupted }
}

export function driver(
  advance: TaskDriver["advance"] = () => Promise.resolve(COMPLETE),
): TaskDriver {
  return { initial: { stage: "develop", done: false, evidence: "ready" }, advance }
}

/**
 * Fail the coordinator's observation while its advance action is still in flight;
 * the fake action settles only once the drive aborts it, through `onAbort`.
 */
export function failCoordinatorDuringAction(onAbort: () => Promise<TaskProgress>) {
  const state: { stopped: boolean; action?: Promise<TaskProgress> } = { stopped: false }
  const h = fixture(() => "unused")
  h.api.prompt = ({ sessionID }) => {
    state.action = executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal)
    return Promise.resolve({})
  }
  h.api.wait = () => Promise.reject(new Error("orchestrator observation failed"))
  const work = driver(
    (_instructions, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            state.stopped = true
            onAbort().then(resolve, reject)
          },
          { once: true },
        )
      }),
  )
  return { h, state, work }
}

/** Make the host reject the coordinator's interrupt, so its finish cannot be confirmed. */
export function rejectCoordinatorInterrupt(h: ReturnType<typeof fixture>): void {
  h.api.interrupt = ({ sessionID }) => {
    h.interrupted.push(sessionID)
    return Promise.reject(new Error("host interrupt rejected"))
  }
}

/** Make the orchestrator's `wait` hang until the turn is interrupted, as a looping model's turn would. */
export function hangOrchestratorTurns(h: ReturnType<typeof fixture>): void {
  h.api.wait = ({ sessionID }, options) => {
    if (sessionID !== h.task.id) {
      return Promise.resolve()
    }
    return new Promise<void>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
        once: true,
      })
    })
  }
}
