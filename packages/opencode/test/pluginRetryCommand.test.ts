/** `/makina-retry-task <plan> <task>` on OpenCode: its usage, each outcome told as a notice, and a resume without a model turn. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import {
  RETRY_TASK_ARGUMENT_HINT,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { type LiveTaskRetryOutcome, registerLiveTaskRetry } from "@makina/core/liveTaskRetry.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  RESULT_TASK_PATH,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)

const TASK = "result"
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  await forEachSequentially(cleanups.splice(0).reverse(), async (cleanup) => {
    await cleanup()
  })
  await cleanUpCommandFixtures()
})

/** Commit the fixture task's record as `status`, as a run that failed it leaves it. */
async function markTask(status: string): Promise<void> {
  const path = join(root, RESULT_TASK_PATH)
  await writeFile(path, (await readFile(path, "utf8")).replace("status: todo", `status: ${status}`))
  await commitAll(root, `chore: mark the task ${status}`)
}

async function retry(api: CommandSessions, args: string): Promise<void> {
  const { commands } = await command(api)
  const retryCommand = commands.get(RETRY_TASK_COMMAND_NAME)
  if (!retryCommand) {
    throw new Error("retry command missing")
  }
  await retryCommand.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${RETRY_TASK_COMMAND_NAME} ${args}`.trimEnd() },
    delivery: "steer",
  } as never)
}

async function liveRun(outcome: LiveTaskRetryOutcome): Promise<string[]> {
  const asked: string[] = []
  cleanups.push(
    await registerLiveTaskRetry(root, RESULT_SLUG, (taskId) => {
      asked.push(taskId)
      return Promise.resolve(outcome)
    }),
  )
  return asked
}

test.each(["", "1", `1 ${TASK} extra`])(
  "a retry with the arguments %j shows its usage and retries nothing",
  async (args) => {
    await repository()
    await markTask("failed")
    const api = new CommandSessions(() => root)
    await retry(api, args)
    expect(api.lastNotice()).toBe(
      `Usage: /${RETRY_TASK_COMMAND_NAME} ${RETRY_TASK_ARGUMENT_HINT} — e.g. /${RETRY_TASK_COMMAND_NAME} 1 add-math-functions`,
    )
    expect(api.parentPrompts).toEqual([])
    expect(api.children).toEqual([])
  },
)

test("a live run takes the failed task back and the person is told so, with nothing resumed", async () => {
  await repository()
  await markTask("failed")
  const api = new CommandSessions(() => root)
  const asked = await liveRun("retried")
  await retry(api, `1 ${TASK}`)
  expect(api.notices.map((notice) => String(notice.description))).toEqual([
    `Retrying ${TASK} of ${RESULT_SLUG} in its live run with a fresh budget.`,
  ])
  expect(asked).toEqual([TASK])
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
})

test("a task the live run does not know is told as a refusal naming it", async () => {
  await repository()
  await markTask("failed")
  const api = new CommandSessions(() => root)
  await liveRun("unknown-task")
  await retry(api, "1 nope")
  expect(api.lastNotice()).toBe(`${RESULT_SLUG} has no task nope that its run runs.`)
})

test("a retry its live run refuses is told with that refusal and resumes nothing", async () => {
  await repository()
  await markTask("failed")
  const api = new CommandSessions(() => root)
  const asked = await liveRun({ refused: "refused: the host left the checkout as it found it" })
  await retry(api, `1 ${TASK}`)
  expect(api.lastNotice()).toBe(
    `Task ${TASK} of ${RESULT_SLUG} was not retried: the host left the checkout as it found it`,
  )
  expect(asked).toEqual([TASK])
  expect(api.children).toEqual([])
})

test("a run that holds its lock but takes no retry is told to wait, and nothing starts", async () => {
  await repository()
  await markTask("failed")
  const api = new CommandSessions(() => root)
  cleanups.push(await acquireLock(root, RESULT_SLUG))
  await retry(api, `1 ${TASK}`)
  expect(api.lastNotice()).toBe(
    `The run of ${RESULT_SLUG} is stopping or past its task stage; retry ${TASK} once it has ended.`,
  )
  expect(api.children).toEqual([])
})

test("with no run live a task that has not failed is refused and the record is untouched", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const before = await readFile(join(root, RESULT_TASK_PATH), "utf8")
  await retry(api, `1 ${TASK}`)
  expect(api.lastNotice()).toBe(
    `Task ${TASK} of ${RESULT_SLUG} has not failed; nothing was retried.`,
  )
  expect(await readFile(join(root, RESULT_TASK_PATH), "utf8")).toBe(before)
  expect(api.children).toEqual([])
})

test("an unknown plan is refused before anything is asked of a run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const asked = await liveRun("retried")
  await retry(api, `99 ${TASK}`)
  expect(api.lastNotice()).toStartWith("Makina implementation refused:")
  expect(asked).toEqual([])
})

test("with no run live a failed task resumes the run with no model turn, in the retry's own words", async () => {
  await repository()
  await markTask("failed")
  const api = new CommandSessions(() => root)
  await retry(api, `1 ${TASK}`)
  expect(api.notices.map((notice) => String(notice.description))[0]).toBe(
    `Resuming ${RESULT_SLUG}: ${TASK} and every other failed task retry with a fresh budget.`,
  )
  expect(api.parentPrompts).toEqual([])
  expect(await api.waitForReportContaining("completed: plan 0001-result")).toContain(
    "completed: plan 0001-result",
  )
  expect(
    api.notices.some((notice) => String(notice.description).includes(STOP_PLAN_COMMAND_TEXT.name)),
  ).toBe(false)
})
