/** A task's update: kept from a report that claims completion, and told at most once when the task lands. */

import { expect, test } from "bun:test"
import { loadCheckpoint, taskState } from "../src/checkpoint.ts"
import type { FactoryDeps, TaskRunContext } from "../src/factoryTypes.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { MAX_UPDATE_CHARACTERS } from "../src/planFollowers.ts"
import { developerFailurePacket } from "../src/prompts.ts"
import { keepTaskUpdate, tellTaskLanded } from "../src/taskUpdate.ts"
import type { FactoryConfig, Task, TaskStatus } from "../src/types.ts"
import { trackerTarget } from "../src/workSource.ts"
import { baseCheckpoint, SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { completeReport, failedReport } from "./developerReport.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { jiraOptions, TOKEN } from "./sourceJiraFixture.ts"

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

function sourceSettings(jira: FakeJira): FactoryConfig {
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
async function landedTask(
  config: FactoryConfig,
): Promise<{ context: TaskRunContext; logs: string[] }> {
  const root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const tstate = taskState(checkpoint, "a")
  tstate.update = "The command now has a flag."
  const logs: string[] = []
  const deps = {
    root,
    config,
    plan: { slug: checkpoint.slug },
    log: (line: string) => logs.push(line),
  }
  const statuses = new Map<string, TaskStatus>([
    ["a", "done"],
    ["b", "todo"],
  ])
  const task = { id: "a", title: "Add the flag" } as Task
  const context = { deps: deps as unknown as FactoryDeps, task, tstate, statuses, checkpoint }
  return { context: context as TaskRunContext, logs }
}

async function takeItem(root: string, jira: FakeJira, slug: string): Promise<void> {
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
    const { context, logs } = await landedTask(sourceSettings(jira))
    const { root } = context.deps
    await takeItem(root, jira, context.checkpoint.slug)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      await tellTaskLanded(context)
      await tellTaskLanded(context)
    })
    expect(jira.issue(KEY).comments).toEqual([
      `A task of plan ${context.checkpoint.slug} is done (1 of 2): Add the flag\n\nIt passed its checks and an independent review. Its implementer's note: The command now has a flag.`,
    ])
    expect((await loadCheckpoint(root, context.checkpoint.slug))?.tasks.a?.followersTold).toBe(true)
    expect(logs).toEqual([])
  })
})

test("a comment the tracker refuses is logged, the task stays told and nothing is thrown", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.addIssue({ key: KEY, summary: "Add a flag" })
    const { context, logs } = await landedTask(sourceSettings(jira))
    await takeItem(context.deps.root, jira, context.checkpoint.slug)
    await withEnv({ [TOKEN_VARIABLE]: "wrong" }, () => tellTaskLanded(context))
    expect(jira.issue(KEY).comments).toEqual([])
    expect(context.tstate.followersTold).toBe(true)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(`Jira item ${KEY} was not told of its progress: Jira refused POST`)
  })
})

test("a plan without followers leaves its checkpoint alone", async () => {
  const { context, logs } = await landedTask(parsedLines())
  await tellTaskLanded(context)
  expect(context.tstate.followersTold).toBeUndefined()
  expect(await loadCheckpoint(context.deps.root, context.checkpoint.slug)).toBeUndefined()
  expect(logs).toEqual([])
})
