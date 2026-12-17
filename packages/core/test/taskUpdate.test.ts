/** A task's update: kept from a report that claims completion, and told at most once when the task lands. */

import { expect, mock, spyOn, test } from "bun:test"
import { mkdir, readdir } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, slugDir, taskState } from "../src/checkpoint.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { MAX_UPDATE_CHARACTERS, type PlanFollowers, runTracker } from "../src/planFollowers.ts"
import { developerFailurePacket } from "../src/prompts.ts"
import {
  createTaskUpdates,
  keepTaskUpdate,
  MAX_PENDING_UPDATES,
  UPDATE_DRAIN_MS,
} from "../src/taskUpdate.ts"
import type { FactoryConfig } from "../src/types.ts"
import { trackerTarget } from "../src/workSource.ts"
import { baseCheckpoint, SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { completeReport, failedReport } from "./developerReport.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jsonReply, withService } from "./httpServer.ts"
import { jiraOptions, TOKEN } from "./sourceJiraFixture.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-task-update-")
const KEY = "ABC-12"
const TOKEN_VARIABLE = "TASK_UPDATE_TOKEN"
/** A word that would tell a role where its update is shown. */
const NAMES_A_TRACKER = /jira|github|gitlab|tracker|ticket|issue|comment/iu

test("the update of a report that claims completion is kept as one bounded line, and a later report without one keeps it", () => {
  const tstate = taskState(baseCheckpoint("/repo", { phase: "running" }), "a")
  keepTaskUpdate(tstate, completeReport("Done"))
  expect(tstate.update).toBeUndefined()
  keepTaskUpdate(tstate, completeReport("Done", "  The command\nnow has a flag.  "))
  expect(tstate.update).toBe("The command now has a flag.")
  keepTaskUpdate(tstate, completeReport("Closed the findings."))
  keepTaskUpdate(tstate, failedReport("Blocked", ["Tried"], ["proof: exit 1"]))
  keepTaskUpdate(tstate, "no report at all")
  expect(tstate.update).toBe("The command now has a flag.")
  keepTaskUpdate(tstate, completeReport("Done", "x".repeat(MAX_UPDATE_CHARACTERS + 1)))
  expect(tstate.update).toHaveLength(MAX_UPDATE_CHARACTERS)
})

test("the report instructions ask for an update for the people who follow the work, and name no tracker", () => {
  const asked = developerFailurePacket("evidence")
    .split("\n")
    .find((line) => line.startsWith('With COMPLETE you may add optional "update": '))
  expect(asked).toContain("for the people who asked for this work and follow it")
  expect(asked).toContain("The host shows it to them only once the task is accepted.")
  expect(asked).not.toMatch(NAMES_A_TRACKER)
})

function sourceSettings(jira: { url: string }): FactoryConfig {
  return parsedLines(
    "[jira]",
    `site = "${jira.url}"`,
    'deployment = "datacenter"',
    `token_env = "${TOKEN_VARIABLE}"`,
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC"',
  )
}

/** The context of a task that just landed in a run of `config`, with what it logged. */
async function landedTask(config: FactoryConfig, signal = new AbortController().signal) {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const tstate = taskState(checkpoint, "a")
  tstate.update = "The command now has a flag."
  const logs: string[] = []
  const deps = { root, config, signal, log: (line: string) => logs.push(line) }
  const tracker = runTracker({ ...deps, slug: checkpoint.slug })
  const task = { id: "a", title: "Add the flag" }
  const updates = createTaskUpdates(deps, checkpoint, tracker, { done: 0, total: 2 })
  return { root, checkpoint, tstate, task, updates, tracker, logs }
}

async function takeItem(root: string, jira: { url: string }, slug: string): Promise<void> {
  await saveIntakeRecord(root, {
    ...trackerTarget("jira", jira.url, "datacenter"),
    key: KEY,
    url: `${jira.url}/browse/${KEY}`,
    title: "Add a flag",
    digest: "a".repeat(SHA256_OID_LENGTH),
    state: "approved",
    attempts: 1,
    branch: "plans/taken-item",
    plans: [slug],
  })
}

test("a landed task's followers are told once, and the task is recorded as told before anything is posted", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.addIssue({ key: KEY, summary: "Add a flag" })
    const { root, checkpoint, task, updates, logs } = await landedTask(sourceSettings(jira))
    await takeItem(root, jira, checkpoint.slug)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      updates.landed(task)
      updates.landed(task)
      await updates.drain()
    })
    expect(jira.issue(KEY).comments).toEqual([
      `A task of plan ${checkpoint.slug} is done (1 of 2): Add the flag\n\nIt passed its checks and an independent review. Its implementer's note: The command now has a flag.`,
    ])
    expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a?.followersTold).toBe(true)
    expect(logs).toEqual([])
  })
})

test("a comment the tracker refuses is logged, the task stays told and nothing is thrown", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.addIssue({ key: KEY, summary: "Add a flag" })
    const { root, checkpoint, tstate, task, updates, logs } = await landedTask(sourceSettings(jira))
    await takeItem(root, jira, checkpoint.slug)
    updates.landed(task)
    await withEnv({ [TOKEN_VARIABLE]: "wrong" }, updates.drain)
    expect(jira.issue(KEY).comments).toEqual([])
    expect(tstate.followersTold).toBe(true)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(`Jira item ${KEY} was not told of its progress: Jira refused POST`)
  })
})

test("a plan without followers leaves its checkpoint alone", async () => {
  const { root, checkpoint, tstate, task, updates, logs } = await landedTask(parsedLines())
  updates.landed(task)
  await updates.drain()
  expect(tstate.followersTold).toBeUndefined()
  expect(await loadCheckpoint(root, checkpoint.slug)).toBeUndefined()
  expect(logs).toEqual([])
})

test("a later approval invalidates a missed association, and a missing token is retried without losing the request reference", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.addIssue({ key: KEY, summary: "Add a flag" })
    const { root, checkpoint, tracker, logs } = await landedTask(sourceSettings(jira))
    await takeItem(root, jira, "0002-another")
    expect(await tracker.item()).toBeUndefined()
    expect(await tracker.followers()).toBeUndefined()
    await takeItem(root, jira, checkpoint.slug)
    expect((await tracker.item())?.key).toBe(KEY)
    expect(logs).toEqual([])
    await withEnv({ [TOKEN_VARIABLE]: undefined }, async () => {
      expect(await tracker.followers()).toBeUndefined()
    })
    expect(logs[0]).toContain(TOKEN_VARIABLE)
    expect(jira.calls()).toEqual([])
    const followers = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, tracker.followers)
    await followers?.tell("A task is done.")
    expect(jira.issue(KEY).comments).toEqual(["A task is done."])
  })
})

test("a failed checkpoint write logs the failure and sends no comment", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const { root, checkpoint, task, updates, logs } = await landedTask(sourceSettings(jira))
    await takeItem(root, jira, checkpoint.slug)
    const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
    await mkdir(file, { recursive: true })
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      updates.landed(task)
      await updates.drain()
    })
    expect(logs[0]).toContain("task a: its plan's followers were not told that it landed")
    expect(jira.calls()).toEqual([])
    expect(await readdir(file)).toEqual([])
  })
})

for (const [stop, message, timeout] of [
  ["run stop", "the run was stopped", UPDATE_DRAIN_MS / 2],
  ["drain deadline", "progress comment(s) ended", UPDATE_DRAIN_MS * 2],
] as const) {
  test(`a ${stop} ends the wait for stalled followers without recording or posting a comment`, async () => {
    const controller = new AbortController()
    const jira = { url: "http://127.0.0.1:9" }
    const { root, checkpoint, tstate, task, tracker, updates, logs } = await landedTask(
      sourceSettings(jira),
      controller.signal,
    )
    const started = Promise.withResolvers<void>()
    const lookup = Promise.withResolvers<PlanFollowers>()
    const tell = mock(() => Promise.resolve())
    const followers = spyOn(tracker, "followers").mockImplementation(() => {
      started.resolve()
      return lookup.promise
    })
    const next = taskState(checkpoint, "b")
    updates.landed(task)
    updates.landed({ id: "b", title: "Second" })
    await within(started.promise, "the stalled follower lookup")
    if (stop === "run stop") {
      controller.abort(new Error(message))
    }
    const drained = updates.drain()
    try {
      await within(drained, "the stalled lookup to leave the queue", timeout)
      expect(logs[0]).toContain(message)
    } finally {
      lookup.resolve({ tell })
      await within(drained, "the queue to drain")
      followers.mockRestore()
    }
    expect(await loadCheckpoint(root, checkpoint.slug)).toBeUndefined()
    expect(tstate.followersTold).toBeUndefined()
    expect(next.followersTold).toBeUndefined()
    expect(tell).not.toHaveBeenCalled()
  })

  test(`a ${stop} cancels a blocked post and leaves queued tasks untold`, async () => {
    const arrived = Promise.withResolvers<void>()
    await withService(
      async (_request, service) => {
        arrived.resolve()
        await service.held()
        return jsonReply({})
      },
      async (service) => {
        const jira = { url: service.url("") }
        const controller = new AbortController()
        const { root, checkpoint, task, updates, logs } = await landedTask(
          sourceSettings(jira),
          controller.signal,
        )
        await takeItem(root, jira, checkpoint.slug)
        const next = taskState(checkpoint, "b")
        await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
          updates.landed(task)
          updates.landed({ id: "b", title: "Second" })
          await within(arrived.promise, "the blocked POST")
          if (stop === "run stop") {
            controller.abort(new Error(message))
          }
          await within(updates.drain(), "the queue to drain", timeout)
        })
        expect(service.requests).toHaveLength(1)
        expect(next.followersTold).toBeUndefined()
        expect(
          (await loadCheckpoint(root, checkpoint.slug))?.tasks.b?.followersTold,
        ).toBeUndefined()
        expect(logs[0]).toContain(message)
      },
    )
  })
}

test("the notification queue logs a skipped comment at capacity and never marks it told", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const controller = new AbortController()
    const { checkpoint, updates, logs } = await landedTask(sourceSettings(jira), controller.signal)
    for (let i = 0; i <= MAX_PENDING_UPDATES; i += 1) {
      const id = String(i)
      taskState(checkpoint, id)
      updates.landed({ id, title: id })
    }
    controller.abort()
    await updates.drain()
    expect(logs).toEqual([
      `task ${MAX_PENDING_UPDATES}: its progress comment was skipped because ${MAX_PENDING_UPDATES} earlier comments are still pending`,
    ])
    expect(checkpoint.tasks[String(MAX_PENDING_UPDATES)]?.followersTold).toBeUndefined()
    expect(jira.calls()).toEqual([])
  })
})
