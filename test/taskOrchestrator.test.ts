import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import { COMPLETE, driver, fixture } from "./taskOrchestratorHarness.ts"

const RELOAD_PROOF = "test/taskOrchestrator.reload.ts"
/** A fresh Bun process, its preload and both module instances load well within this bound. */
const RELOAD_PROOF_TIMEOUT_MS = 30_000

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
  expect(h.prompts[0]?.text).toContain(
    "a declared `main()` that nothing calls runs no tool and returns `null`",
  )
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
    // report the reloaded copy's unexecuted lines against src/taskAction.ts.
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
