import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { startStopMonitor } from "../src/runControl.ts"
import type { TranscriptMessage } from "../src/sessionShapes.ts"
import { type SessionApi, takeActivityWarnings } from "../src/sessions.ts"
import {
  driveTaskOrchestrator,
  executeTaskAction,
  finishTaskOrchestrator,
  orchestratorStage,
  type TaskDriver,
  type TaskOrchestrator,
  TaskOrchestratorFailure,
  type TaskProgress,
} from "../src/taskOrchestrator.ts"
import { roleVerification, verificationShellRestricted } from "../src/verification.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { recordTurn, retainingSessionApi } from "./sessionApi.ts"
import { within } from "./timing.ts"

const OVERSIZED_INSTRUCTIONS = 4001
/** An unconfirmed interrupt over an unrestorable mutation names both causes, in order. */
const BOTH_REFUSAL_REASONS = /could not be confirmed stopped .*; also .*host could not restore it/u
/** A grace short enough to expire inside one test, long enough to follow the terminal outcome. */
const SHORT_SUMMARY_GRACE_MS = 20
const IDLE_EXHAUSTED = /made no makina_task call for 20 ms, 3 times/u
const RELOAD_PROOF = "test/taskOrchestrator.reload.ts"
/** A fresh Bun process, its preload and both module instances load well within this bound. */
const RELOAD_PROOF_TIMEOUT_MS = 30_000
const COMPLETE = {
  stage: "done",
  done: true,
  evidence: "gates passed; independent review accepted; landed as abc",
  outcome: { ok: true, detail: "landed as abc" },
} satisfies TaskProgress

const scratchDirectory = scratchDirectories("makina-task-orchestrator-")

/** A real committed checkout, so read-only consultation snapshots observe actual Git state. */
async function repository(): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root, "task")
  await writeFile(join(root, "README.md"), "# task\n")
  await commitAll(root, "chore: seed task checkout")
  return root
}

function fixture(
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

function driver(advance: TaskDriver["advance"] = () => Promise.resolve(COMPLETE)): TaskDriver {
  return { initial: { stage: "develop", done: false, evidence: "ready" }, advance }
}

test("the task orchestrator's own model invokes its scoped tool and returns the verified result", async () => {
  const actions: string[] = []
  const h = fixture(async (_text, id) => {
    const result = await executeTaskAction(
      id,
      { action: "advance", instructions: "Prove the approved task." },
      new AbortController().signal,
    )
    return `Task report: ${result.evidence}`
  })
  const result = await driveTaskOrchestrator(
    h.task,
    driver((instructions) => {
      actions.push(instructions)
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toContain("independent review accepted")
  expect(actions).toEqual(["Prove the approved task."])
  expect(h.prompts[0]?.text).toContain("do not end your turn before a terminal result")
  expect(h.prompts[0]?.text).toContain(h.task.brief)
  expect(h.prompts[0]?.text).toContain(
    "never copy that evidence, reports, logs or code into instructions",
  )
  expect(h.prompts[0]?.text).toContain('stage="architect" means action="advance"')
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("the orchestrator remains in its model/tool turn while its developer action is blocked", async () => {
  const busy = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let modelActive = false
  const observed: boolean[] = []
  const h = fixture(async (_text, id) => {
    modelActive = true
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    modelActive = false
    return "Task done."
  })
  const run = driveTaskOrchestrator(
    h.task,
    driver(async () => {
      observed.push(modelActive)
      busy.resolve()
      await release.promise
      observed.push(modelActive)
      return COMPLETE
    }),
  )
  await busy.promise
  expect(modelActive).toBe(true)
  expect(h.interrupted).toEqual([])
  release.resolve()
  await run
  expect(observed).toEqual([true, true])
  expect(modelActive).toBe(false)
})

test("a terminal result is idempotent and cannot rerun the task", async () => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  })
  await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(advances).toBe(1)
})

test("other sessions and concurrent actions cannot take over an active task", async () => {
  const h = fixture(async (_text, id) => {
    await expect(
      executeTaskAction("main", { action: "advance" }, new AbortController().signal),
    ).rejects.toThrow("not an active task orchestrator")
    const first = executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    await expect(
      executeTaskAction(id, { action: "advance" }, new AbortController().signal),
    ).rejects.toThrow("action in flight")
    await first
    return "done"
  })
  await driveTaskOrchestrator(h.task, driver())
})

test(
  "a reloaded tool module routes to the same bound task instead of requiring an instance-local callback",
  async () => {
    // A second module instance runs in a child process: in-process, Bun's coverage would
    // report the reloaded copy's unexecuted lines against src/taskOrchestrator.ts.
    const child = Bun.spawn(["bun", "run", RELOAD_PROOF], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    expect(stdout).toContain("reloaded instance shared the task binding")
  },
  RELOAD_PROOF_TIMEOUT_MS,
)

/**
 * Fail the coordinator's observation while its advance action is still in flight;
 * the fake action settles only once the drive aborts it, through `onAbort`.
 */
function failCoordinatorDuringAction(onAbort: () => Promise<TaskProgress>) {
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

test("orchestrator failure cancels and settles in-flight host work before releasing its binding", async () => {
  const { h, state, work } = failCoordinatorDuringAction(() =>
    Promise.reject(new Error("advance cancelled")),
  )
  const failure = await driveTaskOrchestrator(h.task, work).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  expect(String(failure)).toContain("orchestrator observation failed")
  expect(state.stopped).toBe(true)
  await expect(state.action ?? Promise.resolve()).rejects.toThrow("advance cancelled")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a terminal outcome an in-flight action records after the coordinator fails is adopted", async () => {
  const { h, state, work } = failCoordinatorDuringAction(() =>
    Promise.resolve({
      stage: "failed",
      done: true,
      evidence: "recorded failure",
      outcome: { ok: false, detail: "recorded failure" },
    }),
  )
  const result = await driveTaskOrchestrator(h.task, work)
  expect(result.outcome).toEqual({ ok: false, detail: "recorded failure" })
  expect(result.summary).toStartWith("Orchestrator summary unavailable: ")
  expect(result.summary).toContain("orchestrator observation failed")
  expect(result).not.toHaveProperty("cleanupError")
  expect(state.stopped).toBe(true)
  expect((await state.action)?.stage).toBe("failed")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a late terminal outcome keeps an unconfirmed coordinator finish as its cleanup error", async () => {
  const { h, work } = failCoordinatorDuringAction(() => Promise.resolve(COMPLETE))
  rejectCoordinatorInterrupt(h)
  const result = await driveTaskOrchestrator(h.task, work)
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toContain("orchestrator observation failed")
  expect(String(result.cleanupError)).toContain("host interrupt rejected")
})

/** Make the host reject the coordinator's interrupt, so its finish cannot be confirmed. */
function rejectCoordinatorInterrupt(h: ReturnType<typeof fixture>): void {
  h.api.interrupt = ({ sessionID }) => {
    h.interrupted.push(sessionID)
    return Promise.reject(new Error("host interrupt rejected"))
  }
}

test("an unconfirmed coordinator finish keeps the verified outcome and releases the binding", async () => {
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "Task done."
  })
  rejectCoordinatorInterrupt(h)
  const result = await driveTaskOrchestrator(h.task, driver())
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toBe("Task done.")
  expect(String(result.cleanupError)).toContain("cannot confirm interruption")
  expect(String(result.cleanupError)).toContain("host interrupt rejected")
  expect(h.interrupted).toEqual(["orchestrator"])
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test("a confirmed coordinator finish reports no cleanup failure", async () => {
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "Task done."
  })
  expect(await driveTaskOrchestrator(h.task, driver())).not.toHaveProperty("cleanupError")
})

test("a driver failure after a confirmed finish carries the driver error as its cause and message", async () => {
  const h = fixture(() => Promise.resolve("ended early"))
  const failure = await driveTaskOrchestrator(h.task, driver()).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  const { cause, cleanupError, coordinatorFinished, message } = failure as TaskOrchestratorFailure
  expect(coordinatorFinished).toBe(true)
  expect(cleanupError).toBeUndefined()
  expect(cause).toBeInstanceOf(Error)
  expect(message).toBe((cause as Error).message)
  expect(message).toContain("orchestrator ended before its task reached")
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("a driver failure and an unconfirmed finish are both reported, the driver failure first", async () => {
  const h = fixture(() => Promise.resolve("ended early"))
  rejectCoordinatorInterrupt(h)
  const failure = await driveTaskOrchestrator(h.task, driver()).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TaskOrchestratorFailure)
  const { cause, cleanupError, coordinatorFinished, message } = failure as TaskOrchestratorFailure
  expect(coordinatorFinished).toBe(false)
  expect(String(cause)).toContain("orchestrator ended before its task reached")
  expect(String(cleanupError)).toContain("host interrupt rejected")
  expect(message.startsWith(`${(cause as Error).message}\n`)).toBe(true)
  expect(message).toContain("Task orchestrator cleanup also failed: cannot confirm interruption")
  await expect(
    executeTaskAction(h.task.id, { action: "advance" }, new AbortController().signal),
  ).rejects.toThrow("not an active task orchestrator")
})

test.each([
  {},
  { action: "land" },
  { action: "advance", instructions: 1 },
  { action: "advance", [SESSION_ID_FIELD]: "some-other-task" },
  { action: "advance", instructions: "x".repeat(OVERSIZED_INSTRUCTIONS) },
])("invalid task requests fail closed: %j", async (input) => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    await expect(executeTaskAction(id, input, new AbortController().signal)).rejects.toThrow(
      "refused:",
    )
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  })
  await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(advances).toBe(1)
})

test("oversized task instructions are refused with their length and the remedy, never forwarded", async () => {
  let advances = 0
  const h = fixture(async (_text, id) => {
    await expect(
      executeTaskAction(
        id,
        { action: "advance", instructions: "x".repeat(OVERSIZED_INSTRUCTIONS) },
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      `refused: task instructions must be a string of at most 4000 characters (received ${OVERSIZED_INSTRUCTIONS}); the host already forwards the complete failure history`,
    )
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  })
  await driveTaskOrchestrator(
    h.task,
    driver(() => {
      advances += 1
      return Promise.resolve(COMPLETE)
    }),
  )
  expect(advances).toBe(1)
})

test("claiming success without invoking task tools never causes main-chat fallback execution", async () => {
  let advances = 0
  const h = fixture(() => "Everything is done.")
  await expect(
    driveTaskOrchestrator(
      h.task,
      driver(() => {
        advances += 1
        return Promise.resolve(COMPLETE)
      }),
    ),
  ).rejects.toThrow("before its task reached a verified terminal state")
  expect(h.prompts).toHaveLength(2)
  expect(advances).toBe(0)
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("the coordinator can recover from ending early, but only by completing its tool workflow", async () => {
  const h = fixture(async (text, id) => {
    if (text.startsWith("Your task is still")) {
      await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    }
    return "report"
  })
  expect((await driveTaskOrchestrator(h.task, driver())).outcome.ok).toBe(true)
  expect(h.prompts).toHaveLength(2)
})

test("architect consultation is a nested, read-only action requested by the task coordinator", async () => {
  const worktree = await repository()
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      expect(verificationShellRestricted(id)).toBe(false)
      expect(roleVerification(id, "heavy").gates[0]?.scope).toBe("integration")
      return "Use the existing boundary."
    }
    const advice = await executeTaskAction(
      id,
      { action: "architect", instructions: "Which boundary owns this change?" },
      new AbortController().signal,
    )
    expect(advice.evidence).toBe("Use the existing boundary.")
    await expect(
      executeTaskAction(id, { action: "architect" }, new AbortController().signal),
    ).rejects.toThrow("one architect consultation")
    await executeTaskAction(
      id,
      { action: "advance", instructions: advice.evidence },
      new AbortController().signal,
    )
    return "Used architecture guidance and completed the task."
  }, worktree)
  h.task.architectGates = [{ name: "heavy", command: "true", scope: "integration" }]
  await driveTaskOrchestrator(h.task, driver())
  expect(h.created[0]).toMatchObject({
    parentId: "orchestrator",
    title: "Architect: 0101-add-result · test/architect",
    directory: worktree,
  })
  // The read-only consultation keeps verification authority but every side effect is denied.
  expect(h.created[0]?.rules).toEqual([
    { action: "*", resource: "*", effect: "allow" },
    ...[
      "edit",
      "subagent",
      "makina_implement",
      "makina_repair",
      "makina_repair_feedback",
      "makina_task",
      "makina_plan",
      "makina_config",
    ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
    { action: "external_directory", resource: "*", effect: "deny" },
  ])
  expect(h.interrupted).toEqual(["architect", "orchestrator"])
})

test("a stop during the consultation interrupts the architect through the stop monitor", async () => {
  const worktree = await repository()
  const sessions = new Set<string>()
  const parent = new AbortController()
  let interruptedAtStop: string[] = []
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      expect(sessions.has("architect")).toBe(true)
      parent.abort(new Error("dashboard stop"))
      // The monitor sends its host interrupts in the stop's own tick, before this turn unwinds.
      interruptedAtStop = [...h.interrupted]
      return "Use the existing boundary."
    }
    await executeTaskAction(
      id,
      { action: "architect", instructions: "Which boundary owns this change?" },
      new AbortController().signal,
    )
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "Completed the task."
  }, worktree)
  const monitor = startStopMonitor({
    root: worktree,
    slug: "absent-plan",
    api: h.api,
    sessions,
    parentSignal: parent.signal,
    log: () => undefined,
  })
  h.task.trackSession = (id) => sessions.add(id)
  h.task.untrackSession = (id) => sessions.delete(id)
  try {
    await driveTaskOrchestrator(h.task, driver())
  } finally {
    monitor.dispose()
  }
  expect(monitor.controller.signal.aborted).toBe(true)
  expect(interruptedAtStop).toEqual(["architect"])
  // Finishing the consultation releases its stop-monitor registration.
  expect(sessions.has("architect")).toBe(false)
})

test("a consultation that edits and commits is refused and the clean checkout is restored", async () => {
  const worktree = await repository()
  const head = await revParse(worktree, "HEAD")
  const advanced: string[] = []
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "README.md"), "# rewritten\n")
      await writeFile(join(worktree, "scratch.txt"), "untracked\n")
      await gitOk(worktree, ["add", "README.md"])
      await gitOk(worktree, ["commit", "--quiet", "-m", "chore: architect edit"])
      return "Use the boundary I just rewrote."
    }
    await expect(
      executeTaskAction(id, { action: "architect", instructions: "Where?" }, AbortSignal.any([])),
    ).rejects.toThrow("the host restored the pre-consultation checkout")
    advanced.push((await executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))).stage)
    return "Completed without the refused advice."
  }, worktree)
  expect((await driveTaskOrchestrator(h.task, driver())).outcome.ok).toBe(true)
  expect(advanced).toEqual(["done"])
  expect(await revParse(worktree, "HEAD")).toBe(head)
  expect(await statusClean(worktree)).toBe(true)
  expect(await Bun.file(join(worktree, "README.md")).text()).toBe("# task\n")
  expect(await Bun.file(join(worktree, "scratch.txt")).exists()).toBe(false)
})

test("a consultation that mutates a dirty checkout poisons the task so it fails closed", async () => {
  const worktree = await repository()
  await writeFile(join(worktree, "README.md"), "# pending host edit\n")
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "README.md"), "# architect edit\n")
      return "advice"
    }
    await expect(
      executeTaskAction(id, { action: "architect", instructions: "Where?" }, AbortSignal.any([])),
    ).rejects.toThrow("the host could not restore it")
    await expect(executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))).rejects.toThrow(
      "read-only architect consultation changed the task checkout",
    )
    return "Tried to continue."
  }, worktree)
  await expect(driveTaskOrchestrator(h.task, driver())).rejects.toThrow(
    "the host could not restore it",
  )
  expect(await Bun.file(join(worktree, "README.md")).text()).toBe("# architect edit\n")
})

test("a failed consultation turn is still checked for checkout mutations", async () => {
  const worktree = await repository()
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "leftover.txt"), "partial\n")
      throw new Error("architect turn failed")
    }
    const refusal = await executeTaskAction(
      id,
      { action: "architect", instructions: "Where?" },
      AbortSignal.any([]),
    ).catch((error: unknown) => error)
    expect(String(refusal)).toContain("changed the task checkout")
    await executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))
    return "done"
  }, worktree)
  expect((await driveTaskOrchestrator(h.task, driver())).outcome.ok).toBe(true)
  expect(await statusClean(worktree)).toBe(true)
})

test("an unconfirmed architect interrupt poisons the task even after the checkout is restored", async () => {
  const worktree = await repository()
  const head = await revParse(worktree, "HEAD")
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "README.md"), "# architect edit\n")
      return "advice"
    }
    await expect(
      executeTaskAction(id, { action: "architect", instructions: "Where?" }, AbortSignal.any([])),
    ).rejects.toThrow("session architect could not be confirmed stopped (cannot confirm")
    await expect(executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))).rejects.toThrow(
      "refused: the read-only architect consultation session architect could not be confirmed stopped",
    )
    return "Tried to continue."
  }, worktree)
  const { interrupt } = h.api
  h.api.interrupt = (input, options) => {
    if (input.sessionID === "architect") {
      return Promise.reject(new Error("host cancellation request failed"))
    }
    return interrupt?.(input, options) ?? Promise.resolve()
  }
  let advances = 0
  await expect(
    driveTaskOrchestrator(
      h.task,
      driver(() => {
        advances += 1
        return Promise.resolve(COMPLETE)
      }),
    ),
  ).rejects.toThrow("could not be confirmed stopped")
  expect(advances).toBe(0)
  // The checkout was still judged and restored, though the binding stays poisoned.
  expect(await revParse(worktree, "HEAD")).toBe(head)
  expect(await Bun.file(join(worktree, "README.md")).text()).toBe("# task\n")
})

test("an unconfirmed interrupt over an unrestorable mutation keeps both refusal reasons", async () => {
  const worktree = await repository()
  await writeFile(join(worktree, "README.md"), "# pending host edit\n")
  const h = fixture(async (text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "README.md"), "# architect edit\n")
      return "advice"
    }
    if (text.startsWith("Your task is still")) {
      return "Stopped for recovery."
    }
    const refusal = await executeTaskAction(
      id,
      { action: "architect", instructions: "Where?" },
      AbortSignal.any([]),
    ).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(Error)
    const causes = ((refusal as Error).cause as AggregateError).errors.map(String)
    expect(causes.some((cause) => cause.includes("host could not restore it"))).toBe(true)
    await expect(executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))).rejects.toThrow(
      BOTH_REFUSAL_REASONS,
    )
    return "Tried to continue."
  }, worktree)
  h.api.interrupt = ({ sessionID }) => {
    if (sessionID === "architect") {
      return Promise.reject(new Error("host cancellation request failed"))
    }
    return Promise.resolve()
  }
  await expect(driveTaskOrchestrator(h.task, driver())).rejects.toThrow("; also ")
})

test("an escalating driver hands the architect action to its takeover and adopts the result", async () => {
  const escalations: string[] = []
  const h = fixture(async (_text, id) => {
    const result = await executeTaskAction(
      id,
      { action: "architect", instructions: "Take over the repair." },
      new AbortController().signal,
    )
    expect(result).toEqual(COMPLETE)
    return "Architect takeover verified."
  })
  const work = driver(() => Promise.reject(new Error("advance must not run")))
  work.escalate = (instructions) => {
    escalations.push(instructions)
    return Promise.resolve(COMPLETE)
  }
  expect((await driveTaskOrchestrator(h.task, work)).outcome).toEqual(COMPLETE.outcome)
  expect(escalations).toEqual(["Take over the repair."])
  // A takeover is not a read-only consultation: no architect session is spawned here.
  expect(h.created).toEqual([])
})

test("a consultation that commits on a detached HEAD is restored to the detached commit", async () => {
  const worktree = await repository()
  await gitOk(worktree, ["checkout", "--quiet", "--detach"])
  const head = await revParse(worktree, "HEAD")
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      await writeFile(join(worktree, "README.md"), "# detached edit\n")
      await gitOk(worktree, ["commit", "--quiet", "-am", "chore: architect edit"])
      return "advice"
    }
    await expect(
      executeTaskAction(id, { action: "architect", instructions: "Where?" }, AbortSignal.any([])),
    ).rejects.toThrow("the host restored the pre-consultation checkout")
    await executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))
    return "done"
  }, worktree)
  expect((await driveTaskOrchestrator(h.task, driver())).outcome.ok).toBe(true)
  expect(await revParse(worktree, "HEAD")).toBe(head)
  expect((await gitOk(worktree, ["branch", "--show-current"])).trim()).toBe("")
  expect(await Bun.file(join(worktree, "README.md")).text()).toBe("# task\n")
})

test("a consultation whose branch the host cannot restore poisons the task", async () => {
  const worktree = await repository()
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      // With its branch deleted, the host's forced checkout of it fails.
      await gitOk(worktree, ["checkout", "--quiet", "--detach"])
      await gitOk(worktree, ["branch", "--quiet", "-D", "task"])
      return "advice"
    }
    await expect(
      executeTaskAction(id, { action: "architect", instructions: "Where?" }, AbortSignal.any([])),
    ).rejects.toThrow("branch task -> a detached HEAD) and the host could not restore it")
    await expect(executeTaskAction(id, { action: "advance" }, AbortSignal.any([]))).rejects.toThrow(
      "the host could not restore it",
    )
    return "Tried to continue."
  }, worktree)
  await expect(driveTaskOrchestrator(h.task, driver())).rejects.toThrow(
    "the host could not restore it",
  )
})

test("a resumed architect takeover exposes retained diagnostics and cannot become a read-only consultation", async () => {
  const h = fixture(async (text, id) => {
    expect(text).toContain("Previous failure: API cannot represent the input")
    await expect(
      executeTaskAction(id, { action: "architect" }, new AbortController().signal),
    ).rejects.toThrow("one architect consultation")
    await executeTaskAction(
      id,
      { action: "advance", instructions: "Implement the repair directly" },
      new AbortController().signal,
    )
    return "Architect repair verified."
  })
  const work = driver()
  work.initial = {
    stage: "architect",
    done: false,
    evidence: "Previous failure: API cannot represent the input",
  }
  expect((await driveTaskOrchestrator(h.task, work)).outcome.ok).toBe(true)
  expect(h.created).toEqual([])
})

test("a missing summary cannot invalidate an already verified task outcome", async () => {
  const h = fixture(async (_text, id) => {
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    throw new Error("summary unavailable")
  })
  const result = await driveTaskOrchestrator(h.task, driver())
  expect(result.outcome.ok).toBe(true)
  expect(result.summary).toContain("summary unavailable")
})

test("stages and the task orchestrator's final reply report upwards without starting another model turn", async () => {
  const h = fixture(() => "unused")
  await orchestratorStage(h.task, "review")
  await finishTaskOrchestrator(
    h.task,
    { ok: true, detail: "landed as abc" },
    "Proof passed; independent review accepted.",
  )
  expect(h.notices[0]?.description).toBe("Task add-result: review.")
  expect(h.notices.at(-1)?.description).toBe(
    "Task add-result done: landed as abc\nProof passed; independent review accepted.",
  )
  expect(h.titles.at(-1)?.title).toBe("Task orchestrator: 0101-add-result — done · test/main#high")
  expect(h.prompts).toEqual([])
})

test("title updates remain readable for live task bindings created before the numbered-title reload", async () => {
  const worktree = await repository()
  const h = fixture(async (_text, id) => {
    if (id === "architect") {
      return "advice"
    }
    await executeTaskAction(id, { action: "architect" }, new AbortController().signal)
    await executeTaskAction(id, { action: "advance" }, new AbortController().signal)
    return "done"
  }, worktree)
  h.task.file = undefined
  await orchestratorStage(h.task, "develop")
  await driveTaskOrchestrator(h.task, driver())
  expect(h.titles[0]?.title).toBe("Task orchestrator: add-result — develop · test/main#high")
  expect(h.created[0]?.title).toBe("Architect: add-result · test/architect")
})

test("title and nested delivery diagnostics reach the main coordinator", async () => {
  const h = fixture(() => "unused")
  h.api.update = () => Promise.reject(new Error("title unavailable"))
  await finishTaskOrchestrator(h.task, { ok: false, detail: "gates failed" }, "Failed proof.")
  expect(takeActivityWarnings(h.api, "main")).toEqual(["title unavailable"])
  expect(h.notices.at(-1)?.description).toContain("gates failed")
})

test("a run stop on the coordinator's turn signal cancels its in-flight action", async () => {
  const run = new AbortController()
  let action: Promise<TaskProgress> | undefined
  let cancelled = false
  const h = fixture(() => "unused")
  h.task.turns = { ...h.task.turns, signal: run.signal }
  h.api.prompt = ({ sessionID }) => {
    // The host's tool-call signal never aborts: only the run signal can stop this action.
    action = executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal)
    action.catch(() => undefined)
    run.abort(new Error("stop requested from the dashboard"))
    return Promise.resolve({})
  }
  const work = driver(
    (_instructions, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true
            reject(signal.reason)
          },
          { once: true },
        )
      }),
  )
  await expect(driveTaskOrchestrator(h.task, work)).rejects.toThrow()
  expect(cancelled).toBe(true)
  await expect(action).rejects.toThrow("stop requested from the dashboard")
})

test("an action is refused before admission once the coordinator's run signal is aborted", async () => {
  const run = new AbortController()
  let advances = 0
  const h = fixture(async (_text, id) => {
    run.abort(new Error("stop requested from the dashboard"))
    await expect(
      executeTaskAction(id, { action: "advance" }, new AbortController().signal),
    ).rejects.toThrow("stop requested from the dashboard")
    return "stopped"
  })
  h.task.turns = { ...h.task.turns, signal: run.signal }
  await expect(
    driveTaskOrchestrator(
      h.task,
      driver(() => {
        advances += 1
        return Promise.resolve(COMPLETE)
      }),
    ),
  ).rejects.toThrow()
  expect(advances).toBe(0)
})

test("a stopped task reports a resumable stopped stage, never a failure", async () => {
  const h = fixture(() => "unused")
  await finishTaskOrchestrator(
    h.task,
    { ok: false, stopped: true, detail: "stopped at gate: stop requested from the dashboard" },
    "Interrupted by the run stop.",
  )
  expect(h.titles.at(-1)?.title).toBe(
    "Task orchestrator: 0101-add-result — stopped · test/main#high",
  )
  expect(h.notices.at(-1)?.description).toStartWith(
    "Task add-result stopped: stopped at gate: stop requested from the dashboard",
  )
})

test("a coordinator turn that outlives a verified terminal outcome is interrupted and the outcome adopted", async () => {
  const hung = Promise.withResolvers<void>()
  const h = fixture(() => "unused")
  h.task.summaryGraceMs = SHORT_SUMMARY_GRACE_MS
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
  h.api.prompt = ({ sessionID, id }) => {
    // The model finishes the task, then never ends its turn.
    executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal).then(
      () => hung.resolve(),
      () => hung.resolve(),
    )
    return Promise.resolve({ id })
  }
  const result = await within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive")
  await hung.promise
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(result.summary).toContain("Orchestrator summary unavailable")
  expect(h.interrupted).toContain(h.task.id)
})

/** Make the orchestrator's `wait` hang until the turn is interrupted, as a looping model's turn would. */
function hangOrchestratorTurns(h: ReturnType<typeof fixture>): void {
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

test("an idle coordinator turn is interrupted and re-prompted to drive the tool", async () => {
  const h = fixture(() => "unused")
  h.task.idleLimitMs = SHORT_SUMMARY_GRACE_MS
  hangOrchestratorTurns(h)
  const texts: string[] = []
  h.api.prompt = ({ sessionID, id, text }) => {
    texts.push(text)
    // Only the re-prompt after the idle interruption drives the task, then ends its turn.
    if (texts.length > 1) {
      h.api.wait = () => Promise.resolve()
      executeTaskAction(sessionID, { action: "advance" }, new AbortController().signal).catch(
        () => undefined,
      )
    }
    return Promise.resolve({ id })
  }
  const result = await within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive")
  expect(result.outcome).toEqual(COMPLETE.outcome)
  expect(texts[1]).toContain("do not wait, poll or sleep")
  expect(h.interrupted).toContain(h.task.id)
})

test("a coordinator idle through every restart fails the task naming the idle bound", async () => {
  const h = fixture(() => "unused")
  h.task.idleLimitMs = SHORT_SUMMARY_GRACE_MS
  hangOrchestratorTurns(h)
  h.api.prompt = ({ id }) => Promise.resolve({ id })
  await expect(
    within(driveTaskOrchestrator(h.task, driver()), "the coordinator drive"),
  ).rejects.toThrow(IDLE_EXHAUSTED)
})

test.each([
  ["direct", 'Call task with action="advance"', "makina_task"],
  ["code-mode", 'Call makina_task with action="advance"', "tools.makina."],
] as const)(
  "a %s host's task coordinator is told to call the task tool by its name on that host",
  async (toolCalling, call, otherHostName) => {
    const h = fixture(async (_text, id) => {
      const result = await executeTaskAction(
        id,
        { action: "advance", instructions: "Prove the approved task." },
        new AbortController().signal,
      )
      return `Task report: ${result.evidence}`
    })
    await driveTaskOrchestrator({ ...h.task, toolCalling }, driver())
    const prompt = h.prompts[0]?.text ?? ""
    expect(prompt).toContain(call)
    expect(prompt).not.toContain(otherHostName)
  },
)
