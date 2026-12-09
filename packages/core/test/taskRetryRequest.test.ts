/** The one retry request both hosts answer: a live run's retry, a resume, and each refusal in its own words. */
import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock } from "../src/checkpointLock.ts"
import { commitAll } from "../src/gitTree.ts"
import { type LiveTaskRetryOutcome, registerLiveTaskRetry } from "../src/liveTaskRetry.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { requestTaskRetry } from "../src/taskRetryRequest.ts"
import { scratchDirectories } from "./execution.ts"
import {
  MATH_ARCHITECTURE,
  mathRepository,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "./planFixture.ts"

const scratch = scratchDirectories("task-retry-request-")
const SLUG = "0001-add-math-module"
const TASK = "add-math-functions"
const PACKET = join("docs", "plans", SLUG, "tasks", "0101-add-math-functions.md")

const cleanups: (() => void | Promise<void>)[] = []
afterEach(() =>
  forEachSequentially(cleanups.splice(0).reverse(), async (cleanup) => {
    await cleanup()
  }),
)

/** A repository with the plan published, whose one task's record says `status`. */
async function repositoryWithTask(status: string): Promise<string> {
  const root = await scratch()
  await mathRepository(root, 'base_branch="main"\n')
  await writePlanDirectory(
    join(root, "docs", "plans", SLUG),
    [
      {
        name: "0101-add-math-functions.md",
        frontmatter: packetFrontmatter({ id: TASK, workstream: '"0001"' }, ["src/math.ts"]),
        body: packetBody(),
      },
    ],
    { architecture: MATH_ARCHITECTURE },
  )
  await commitAll(root, "chore: add math plan")
  if (status !== "todo") {
    const path = join(root, PACKET)
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace("status: todo", `status: ${status}`),
    )
    await commitAll(root, `chore: mark the task ${status}`)
  }
  return root
}

/** Registers a live run's retry answering `outcome`; returns the task ids it was asked for. */
async function liveRun(root: string, outcome: LiveTaskRetryOutcome): Promise<string[]> {
  const asked: string[] = []
  cleanups.push(
    await registerLiveTaskRetry(root, SLUG, (taskId) => {
      asked.push(taskId)
      return Promise.resolve(outcome)
    }),
  )
  return asked
}

test("a live run that takes the task back answers retried, and is asked exactly once", async () => {
  const root = await repositoryWithTask("failed")
  const asked = await liveRun(root, "retried")
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "retried",
    text: `Retrying ${TASK} of ${SLUG} in its live run with a fresh budget.`,
  })
  expect(asked).toEqual([TASK])
})

test("a live run that knows no such task refuses, naming it", async () => {
  const root = await repositoryWithTask("failed")
  await liveRun(root, "unknown-task")
  expect(await requestTaskRetry(root, SLUG, "nope")).toEqual({
    kind: "refused",
    text: `${SLUG} has no task nope that its run runs.`,
  })
})

test("a live run whose task has not failed refuses, naming it", async () => {
  const root = await repositoryWithTask("in_progress")
  await liveRun(root, "not-failed")
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "refused",
    text: `Task ${TASK} of ${SLUG} has not failed in its live run; nothing was retried.`,
  })
})

test("a retry its live run refuses is answered with that refusal's reason", async () => {
  const root = await repositoryWithTask("failed")
  const asked = await liveRun(root, {
    refused: "refused: the host left the checkout as it found it",
  })
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "refused",
    text: `Task ${TASK} of ${SLUG} was not retried: the host left the checkout as it found it`,
  })
  expect(asked).toEqual([TASK])
})

test("a run that holds its lock but takes no retry refuses until it has ended", async () => {
  const root = await repositoryWithTask("failed")
  cleanups.push(await acquireLock(root, SLUG))
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "refused",
    text: `The run of ${SLUG} is stopping or past its task stage; retry ${TASK} once it has ended.`,
  })
})

test("with no run live a task the saved run did not fail refuses and changes nothing", async () => {
  const root = await repositoryWithTask("todo")
  const before = await readFile(join(root, PACKET), "utf8")
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "refused",
    text: `Task ${TASK} of ${SLUG} has not failed; nothing was retried.`,
  })
  expect(await readFile(join(root, PACKET), "utf8")).toBe(before)
})

test("with no run live a task the saved run failed answers resume, which the caller starts", async () => {
  const root = await repositoryWithTask("failed")
  expect(await requestTaskRetry(root, SLUG, TASK)).toEqual({
    kind: "resume",
    text: `Resuming ${SLUG}: ${TASK} and every other failed task retry with a fresh budget.`,
  })
})
