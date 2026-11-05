import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { startStopMonitor } from "../src/runControl.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import { roleVerification, verificationShellRestricted } from "../src/verification.ts"
import { scratchDirectories } from "./execution.ts"
import { COMPLETE, driver, fixture, repository } from "./taskOrchestratorHarness.ts"

const scratchDirectory = scratchDirectories("makina-task-orchestrator-")

/** An unconfirmed interrupt over an unrestorable mutation names both causes, in order. */
const BOTH_REFUSAL_REASONS = /could not be confirmed stopped .*; also .*host could not restore it/u

test("architect consultation is a nested, read-only action requested by the task coordinator", async () => {
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
