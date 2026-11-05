/**
 * Child-process proof that a second module instance of the task orchestrator's tool action
 * (as after a plugin hot reload) routes to the binding the first instance
 * created. It runs outside the coverage-instrumented suite because importing a
 * query-suffixed copy makes Bun report that copy's unexecuted lines against
 * `src/taskAction.ts`. Exits non-zero, naming the failure, on any error.
 */

import process from "node:process"
import { PARENT_ID_KEY } from "../src/externalKeys.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import type { SessionApi } from "../src/sessions.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import type { TaskOrchestrator, TaskProgress } from "../src/taskOrchestratorTypes.ts"
import { recordTurn, retainingSessionApi } from "./sessionApi.ts"

type ExecuteTaskAction = typeof executeTaskAction

const RELOADED_MODULE = "../src/taskAction.ts?task-tool-reload"
const COMPLETE = {
  stage: "done",
  done: true,
  evidence: "landed",
  outcome: { ok: true, detail: "landed" },
} satisfies TaskProgress

/** A host whose orchestrator turn calls the task tool through the reloaded instance. */
function reloadedToolApi(execute: ExecuteTaskAction): SessionApi {
  const messages = new Map<string, TranscriptMessage[]>()
  return retainingSessionApi("/owned/worktree", {
    create: () => Promise.resolve({ id: "unused" }),
    prompt: async (input) => {
      await execute(input.sessionID, { action: "advance" }, new AbortController().signal)
      const turns: TranscriptMessage[] = []
      recordTurn(turns, input, "done")
      messages.set(input.sessionID, turns)
      return { id: input.id }
    },
    context: ({ sessionID }) => Promise.resolve(messages.get(sessionID) ?? []),
  })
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
      [PARENT_ID_KEY]: "main",
      title: "Task orchestrator",
      directory: "/owned",
      model: "test/m",
      permissions: [],
    },
    architectModel: "test/architect",
    toolCalling: "code-mode",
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
  if (!result.outcome.ok) {
    throw new Error("the reloaded instance did not advance the bound task")
  }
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
  let choice: string
  if (error instanceof Error) {
    choice = error.stack ?? error.message
  } else {
    choice = String(error)
  }
  process.stderr.write(`${choice}\n`)
  process.exit(1)
}
