import { afterEach, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import type { TaskRunContext } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { branchHead, revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { withJournal } from "../src/journal.ts"
import { loadPlan } from "../src/plan.ts"
import { createSerializer } from "../src/sequential.ts"
import type { SessionApi } from "../src/sessions.ts"
import { failTask, stopTask } from "../src/taskFailure.ts"
import { taskScopeFailure } from "../src/taskGateScope.ts"
import { removeFixtures } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import {
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(recoveryDirectories))

function stubApi(): SessionApi {
  return {
    create: () => Promise.resolve({ id: "unused" }),
    get: () => Promise.resolve({ id: "unused", directory: "", model: undefined }),
    modelGrammar: {
      accepts: () => true,
      invalid: (role, value) => `${role}: ${value}`,
      unavailable: (role, value) => `${role}: ${value}`,
    },
    move: () => Promise.resolve(),
    prompt: () => Promise.resolve(),
    wait: () => Promise.resolve({ outcome: "succeeded" }),
    context: () => Promise.resolve([]),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  }
}

async function taskContext(): Promise<{
  context: TaskRunContext
  root: string
  taskPath: string
  logs: string[]
}> {
  const h = await fixture()
  const plan = await loadPlan(join(h.root, REL))
  const logs: string[] = []
  const task = required(plan.tasks[1], "task b")
  const context: TaskRunContext = {
    deps: {
      root: h.root,
      plan,
      config: parseFactoryConfig(""),
      api: stubApi(),
      [INVOKING_SESSION_ID_KEY]: "parent",
      toolCalling: "direct",
      log: (text) => logs.push(text),
      recordTokens: () => undefined,
    },
    checkpoint: h.checkpoint,
    task,
    serialized: createSerializer(),
    contract: { plan },
    tstate: h.checkpoint.tasks[task.id],
    worktree: h.taskPath,
    taskBranch: h.checkpoint.tasks[task.id].branch,
    statuses: new Map([
      ["a", "done"],
      ["b", "in_progress"],
    ]),
    developed: false,
    instructions: { agreements: [], readmes: [] },
  }
  return { context, root: h.root, taskPath: h.taskPath, logs }
}

test(
  "a developer scope check reads committed and uncommitted paths once each",
  async () => {
    const { context, taskPath } = await taskContext()
    context.deps.plan.relPath = REL
    await writeFile(join(taskPath, ".mcp.json"), "{}\n")
    await gitOk(taskPath, ["add", ".mcp.json"])
    await gitOk(taskPath, ["commit", "-qm", "test: configuration change"])
    await writeFile(join(taskPath, "other.ts"), "change\n")
    const journal = await testJournal()
    const failure = await withJournal(journal, () => taskScopeFailure(context))
    expect(failure?.output).toContain("Changes to host configuration are refused: .mcp.json")
    expect(failure?.output).toContain("Changes outside this task's touches are refused: other.ts.")
    const commands = (await journalOfType(journal.directory, "git")).flatMap(({ args }) => {
      if (Array.isArray(args) && (args[0] === "diff" || args[0] === "status")) {
        return [args[0]]
      }
      return []
    })
    expect(commands.sort()).toEqual(["diff", "status"])
  },
  RECOVERY_TEST_TIMEOUT_MS,
)

test.each(["true", "false"])(
  "a rename still needs both touches after stopTask preserves it with diff.renames=%s",
  async (renames) => {
    const { context, taskPath } = await taskContext()
    context.deps.plan.relPath = REL
    await gitOk(taskPath, ["config", "diff.renames", renames])
    await gitOk(taskPath, ["mv", ".gitignore", "b.ts"])
    context.task.touches = ["b.ts"]
    const before = await taskScopeFailure(context)
    expect(before?.output).toContain("Changes outside this task's touches are refused: .gitignore.")
    await stopTask(context, "operator stopped")
    expect(await statusClean(taskPath)).toBe(true)
    const head = await revParse(taskPath, "HEAD")
    expect(await taskScopeFailure(context)).toEqual(before)
    expect(await revParse(taskPath, "HEAD")).toBe(head)
    expect(await statusClean(taskPath)).toBe(true)
    context.task.touches.push(".gitignore")
    expect(await taskScopeFailure(context)).toBeUndefined()
  },
  RECOVERY_TEST_TIMEOUT_MS,
)

test("failTask and stopTask refuse to mutate or commit when the checkout moved off its owned task branch", async () => {
  const { context, root, taskPath, logs } = await taskContext()
  await gitOk(taskPath, ["switch", "-q", "-c", "foreign-branch"])
  const foreignHeadBefore = await revParse(taskPath, "HEAD")
  await writeFile(join(taskPath, "foreign-dirty.txt"), "stay uncommitted\n")

  await stopTask(context, "operator stopped")
  expect(await branchHead(root, "foreign-branch")).toBe(foreignHeadBefore)
  expect(await statusClean(taskPath)).toBe(false)
  expect(logs.some((line) => line.includes("interrupted work not committed"))).toBe(true)

  const outcome = await failTask(context, "branch moved")
  expect(outcome.ok).toBe(false)
  expect(await branchHead(root, "foreign-branch")).toBe(foreignHeadBefore)
  expect(await statusClean(taskPath)).toBe(false)
  expect(logs.some((line) => line.includes("failure record not committed"))).toBe(true)
  expect((await loadCheckpoint(root, SLUG))?.tasks.b.stage).toBe("failed")
})

test("failTask still records the failed stage in the checkpoint when restorePlanRecord throws", async () => {
  const { context, root, taskPath, logs } = await taskContext()
  await rm(taskPath, { recursive: true, force: true })

  const outcome = await failTask(context, "missing worktree")
  expect(outcome.ok).toBe(false)
  expect(context.tstate.stage).toBe("failed")
  expect((await loadCheckpoint(root, SLUG))?.tasks.b.stage).toBe("failed")
  expect(logs.some((line) => line.includes("failure record not committed"))).toBe(true)
})

test("an unconfirmed developer stop leaves the checkout untouched and records the session", async () => {
  const { context, root, taskPath } = await taskContext()
  context.deps.plan.relPath = REL
  const head = await revParse(taskPath, "HEAD")
  await writeFile(join(taskPath, "unfinished.txt"), "still in progress\n")
  context.developerSessionId = "unconfirmed"
  context.deps.api = {
    ...stubApi(),
    interrupt: () => Promise.reject(new Error("session still busy")),
  }
  const outcome = await stopTask(context, "disk fault")
  expect(outcome.detail).toContain("disk fault")
  expect(outcome.detail).toContain("session still busy")
  expect(await revParse(taskPath, "HEAD")).toBe(head)
  expect(await statusClean(taskPath)).toBe(false)
  expect((await loadCheckpoint(root, SLUG))?.tasks.b.checkoutLeft).toMatchObject({
    head,
    session: "unconfirmed",
  })
})
