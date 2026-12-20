/** The /makina-retry-task command a failed task's pane button runs: a live run's retry, a resume, and its refusals. */

import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import type { DirectWorkflows } from "@makina/core/directWorkflows.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { type LiveTaskRetryOutcome, registerLiveTaskRetry } from "@makina/core/liveTaskRetry.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { commandUsage } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { bindDirectWorkflows } from "../src/directBinding.ts"
import { PLAN_RECORD, PLAN_SLUG, planRepository } from "./parityFixtures.ts"

const scratch = scratchDirectories("claude-retry-task-")
const SESSION = "ses_retry"
const TASK = "add-math-functions"
const PACKET = join(PLAN_RECORD, "tasks", "0101-add-math-functions.md")

const cleanups: (() => void | Promise<void>)[] = []
afterEach(() =>
  forEachSequentially(cleanups.splice(0).reverse(), async (cleanup) => {
    await cleanup()
  }),
)

/** Binds direct workflows that record each implementation start; returns the starts they saw. */
function bindRecording(): unknown[] {
  const starts: unknown[] = []
  const unused = () => Promise.reject(new Error("not expected"))
  const direct: DirectWorkflows = {
    requestRestatement: unused,
    startRestatedPlanning: unused,
    startImplementation: (start) => {
      starts.push(start)
      return Promise.resolve({ content: "started", started: true })
    },
    startAutoImplementation: unused,
    startItemImplementation: () => Promise.resolve(undefined),
    startRepair: unused,
    watch: unused,
    planningStatus: () => undefined,
  }
  cleanups.push(bindDirectWorkflows(direct))
  return starts
}

/** A repository with the fixture plan published, whose one task's record says `status`. */
async function repositoryWithTask(status: string): Promise<string> {
  const root = await scratch()
  await planRepository(root, true)
  if (status !== "todo") {
    const path = join(root, PACKET)
    const text = await readFile(path, "utf8")
    await writeFile(path, text.replace("status: todo", `status: ${status}`))
    await commitAll(root, `chore: mark the task ${status}`)
  }
  return root
}

/** Registers a live run's retry answering `outcome`; returns the task ids it was asked for. */
async function liveRun(root: string, outcome: LiveTaskRetryOutcome): Promise<string[]> {
  const asked: string[] = []
  cleanups.push(
    await registerLiveTaskRetry(root, PLAN_SLUG, (taskId) => {
      asked.push(taskId)
      return Promise.resolve(outcome)
    }),
  )
  return asked
}

function retry(root: string, args: string) {
  return runHostCommand({ projectDir: root, sessionId: SESSION }, RETRY_TASK_COMMAND_NAME, args)
}

test("a retry names exactly a plan and a task, or refuses with its usage line", async () => {
  const root = await repositoryWithTask("failed")
  const starts = bindRecording()
  await forEachSequentially(["", "1", `1 ${TASK} extra`], async (args) => {
    expect(await retry(root, args)).toEqual({
      ok: false,
      reason: "invalid-arguments",
      message: `Usage: ${commandUsage(RETRY_TASK_COMMAND_NAME)}`,
    })
  })
  expect(starts).toEqual([])
})

test("a live run takes the failed task back at once and nothing is resumed", async () => {
  const root = await repositoryWithTask("failed")
  const starts = bindRecording()
  const asked = await liveRun(root, "retried")
  expect(await retry(root, ` 1  ${TASK} `)).toEqual({
    ok: true,
    text: `Retrying ${TASK} of ${PLAN_SLUG} in its live run with a fresh budget.`,
  })
  expect(asked).toEqual([TASK])
  expect(starts).toEqual([])
})

test("a live run's unknown or unfailed task is refused, naming it", async () => {
  const root = await repositoryWithTask("in_progress")
  bindRecording()
  await liveRun(root, "unknown-task")
  expect(await retry(root, "1 nope")).toEqual({
    ok: false,
    reason: "command-failed",
    message: `${PLAN_SLUG} has no task nope that its run runs.`,
  })
  const other = await repositoryWithTask("in_progress")
  await liveRun(other, "not-failed")
  expect(await retry(other, `1 ${TASK}`)).toEqual({
    ok: false,
    reason: "command-failed",
    message: `Task ${TASK} of ${PLAN_SLUG} has not failed in its live run; nothing was retried.`,
  })
})

test("a retry its live run refuses is answered with that refusal, and nothing is resumed", async () => {
  const root = await repositoryWithTask("failed")
  const starts = bindRecording()
  const asked = await liveRun(root, {
    refused: "refused: the host left the checkout as it found it",
  })
  expect(await retry(root, `1 ${TASK}`)).toEqual({
    ok: false,
    reason: "command-failed",
    message: `Task ${TASK} of ${PLAN_SLUG} was not retried: the host left the checkout as it found it`,
  })
  expect(asked).toEqual([TASK])
  expect(starts).toEqual([])
})

test("with no run live a failed task resumes the run, which can retry eligible failed tasks", async () => {
  const root = await repositoryWithTask("failed")
  const starts = bindRecording()
  expect(await retry(root, `1 ${TASK}`)).toEqual({
    ok: true,
    text: `Resuming ${PLAN_SLUG} to retry ${TASK}. Other eligible failed tasks can also retry.`,
  })
  expect(starts).toEqual([
    { sessionId: SESSION, plan: "1", expected: { root, directory: join(root, PLAN_RECORD) } },
  ])
})

test("with no run live a task that has not failed is refused, and nothing is resumed", async () => {
  const root = await repositoryWithTask("todo")
  const starts = bindRecording()
  expect(await retry(root, `1 ${TASK}`)).toEqual({
    ok: false,
    reason: "command-failed",
    message: `Task ${TASK} of ${PLAN_SLUG} has not failed; nothing was retried.`,
  })
  expect(starts).toEqual([])
})

test("a run that holds its lock but takes no retry is refused until it has ended", async () => {
  const root = await repositoryWithTask("failed")
  const starts = bindRecording()
  cleanups.push(await acquireLock(root, PLAN_SLUG))
  expect(await retry(root, `1 ${TASK}`)).toEqual({
    ok: false,
    reason: "command-failed",
    message: `The run of ${PLAN_SLUG} is stopping or past its task stage; retry ${TASK} once it has ended.`,
  })
  expect(starts).toEqual([])
})
