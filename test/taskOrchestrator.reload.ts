/**
 * Child-process proof that a second module instance of the task orchestrator
 * (as after a plugin hot reload) routes to the binding the first instance
 * created. It runs outside the coverage-instrumented suite because importing a
 * query-suffixed copy makes Bun report that copy's unexecuted lines against
 * `src/taskOrchestrator.ts`. Exits non-zero, naming the failure, on any error.
 */
import process from "node:process"
import type { SessionApi } from "../src/sessions.ts"
import {
  driveTaskOrchestrator,
  executeTaskAction,
  type TaskOrchestrator,
  type TaskProgress,
} from "../src/taskOrchestrator.ts"

type ExecuteTaskAction = typeof executeTaskAction

const RELOADED_MODULE = "../src/taskOrchestrator.ts?task-tool-reload"
const COMPLETE = {
  stage: "done",
  done: true,
  evidence: "landed",
  outcome: { ok: true, detail: "landed" },
} satisfies TaskProgress

/** A host whose orchestrator turn calls the task tool through the reloaded instance. */
function reloadedToolApi(execute: ExecuteTaskAction): SessionApi {
  const messages = new Map<string, unknown[]>()
  return {
    create: () => Promise.resolve({ id: "unused" }),
    get: () => Promise.resolve({ location: { directory: "/owned/worktree" } }),
    move: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.reject(new Error("must retain transcripts")),
    prompt: async (input) => {
      await execute(input.sessionID, { action: "advance" }, new AbortController().signal)
      messages.set(input.sessionID, [
        { id: input.id, type: "user", content: [{ type: "text", text: input.text }] },
        { id: `${input.id}-reply`, type: "assistant", content: [{ type: "text", text: "done" }] },
      ])
      return { id: input.id }
    },
    wait: () => Promise.resolve(),
    context: ({ sessionID }) => Promise.resolve(messages.get(sessionID) ?? []),
    synthetic: () => Promise.resolve(),
    update: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
  }
}

function boundTask(api: SessionApi): TaskOrchestrator {
  return {
    api,
    id: "orchestrator",
    parentId: "main",
    slug: "add-result",
    brief: "Approved task.",
    worktree: "/owned/worktree",
    spawn: {
      parentID: "main",
      title: "Task orchestrator",
      directory: "/owned",
      agent: "build",
      model: "test/m",
      permissions: [],
    },
    architectModel: "test/architect",
    turns: { retries: 0, backoffMs: 0 },
  }
}

async function main(): Promise<void> {
  const reloaded = (await import(RELOADED_MODULE)) as { executeTaskAction: ExecuteTaskAction }
  if (reloaded.executeTaskAction === executeTaskAction) {
    throw new Error("the query-suffixed import did not load a second instance")
  }
  const task = boundTask(reloadedToolApi(reloaded.executeTaskAction))
  const result = await driveTaskOrchestrator(task, {
    initial: { stage: "develop", done: false, evidence: "ready" },
    advance: () => Promise.resolve(COMPLETE),
  })
  if (!result.outcome.ok) throw new Error("the reloaded instance did not advance the bound task")
  const released = await reloaded
    .executeTaskAction(task.id, { action: "advance" }, new AbortController().signal)
    .then(
      () => "accepted",
      (error: unknown) => String(error),
    )
  if (!released.includes("not an active task orchestrator")) {
    throw new Error(`the reloaded instance still saw a released binding: ${released}`)
  }
}

try {
  await main()
  process.stdout.write("reloaded instance shared the task binding\n")
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exit(1)
}
