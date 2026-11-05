import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { driveTaskOrchestrator } from "../src/taskOrchestrator.ts"
import { finishTaskOrchestrator, orchestratorStage } from "../src/taskOrchestratorReport.ts"
import { scratchDirectories } from "./execution.ts"
import { COMPLETE, driver, fixture, repository } from "./taskOrchestratorHarness.ts"

const scratchDirectory = scratchDirectories("makina-task-orchestrator-")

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
  const worktree = await repository(scratchDirectory)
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
  const worktree = await repository(scratchDirectory)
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
