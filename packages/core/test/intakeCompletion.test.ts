/** A tracker item can be implemented without a configured completion transition. */
import { expect, test } from "bun:test"
import { parseFactoryConfig, writeFactoryConfigText } from "../src/config.ts"
import { intakeStep } from "../src/intake.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import { itemDigest } from "../src/intakeText.ts"
import { startItemIfNamed } from "../src/itemImplement.ts"
import { readWatchRecord } from "../src/modeControl.ts"
import { noop } from "../src/noop.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { workSourceOf } from "../src/services.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import type { WatchWorkflows } from "../src/watch.ts"
import { watchStatusText } from "../src/watchStatus.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import { PROJECT, TOKEN, withAzure } from "./sourceAzureFixture.ts"
import { jiraOptions } from "./sourceJiraFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-intake-completion-")
const PLAN = "0001-add"
const TITLE = "Add math"
const SESSION = "item-session"
const TOKEN_VARIABLE = "INTAKE_COMPLETION_TOKEN"
const ENV = { [TOKEN_VARIABLE]: TOKEN }
const TOKEN_SETTING = `token_env = "${TOKEN_VARIABLE}"`

function jiraSettings(url: string): string[] {
  return [
    "[jira]",
    `site = "${url}"`,
    'deployment = "datacenter"',
    TOKEN_SETTING,
    "[source]",
    'kind = "jira"',
    'approve = "automatic"',
    'jql = "project = ABC"',
  ]
}

async function completedFixture(
  settings: string[],
  key: string,
  url: string,
  state: "approved" | "done" = "approved",
) {
  const root = await scratch()
  await initTestRepository(root)
  const configText = ['base_branch = "main"', ...settings, ""].join("\n")
  await writeFactoryConfigText(root, configText)
  const config = parseFactoryConfig(configText)
  const source = await workSourceOf({ root, config })
  if (source === undefined) {
    throw new Error("the fixture has no tracker source")
  }
  await saveIntakeRecord(root, {
    ...source.target,
    key,
    url,
    title: TITLE,
    digest: itemDigest({ title: TITLE, body: "" }),
    state,
    attempts: 1,
    branch: "plans/add",
    plans: [PLAN],
  })
  await publishPlan(root, PLAN, "---\nstatus: completed\n---\n")
  await board(root, `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`)
  return { root, config, source }
}

async function completeWithoutTransition(settings: string[], key: string, url: string) {
  const { root, config, source } = await completedFixture(settings, key, url)
  const lifetime = new PluginLifetime()
  const notices: string[] = []
  const read = () => Promise.reject(new Error("a completed item must not be read"))
  const workflows = {
    lifetime,
    log: noop,
    api: {
      synthetic: ({ description }: { description: string }) => {
        notices.push(description)
        return Promise.resolve()
      },
    },
    planning: { readItem: read },
  } as unknown as WatchWorkflows
  const request = { root, sessionId: SESSION, argument: key }
  try {
    const start = await startItemIfNamed(workflows, request)
    await within(lifetime.settled(), "the scoped item watch to finish")
    const watch = await readWatchRecord(root)
    const record = await readIntakeRecord(root, source.target, key)
    const next = await intakeStep({
      root,
      config,
      source,
      sessionId: SESSION,
      log: noop,
      notice: () => Promise.resolve(),
      signal: lifetime.signal,
      read,
    })
    const rerun = await startItemIfNamed(workflows, request)
    const status = await watchStatusText(root, SESSION)
    const modelStatus = await watchStatusText(root, SESSION, "model")
    return { start, notices, watch, record, rerun, status, modelStatus, next }
  } finally {
    lifetime.end()
    await within(lifetime.settled(), "the test plugin lifetime to end")
  }
}

function jiraCompletion() {
  return withFakeJira(jiraOptions("datacenter"), (jira) =>
    withEnv(ENV, async () => {
      const key = "ABC-7"
      const issue = jira.addIssue({ key, summary: TITLE })
      const { status: before } = issue
      const result = await completeWithoutTransition(
        jiraSettings(jira.url),
        key,
        `${jira.url}/browse/${key}`,
      )
      return {
        ...result,
        before,
        after: issue.status,
        comments: issue.comments,
        transitions: jira.calls().filter(({ path }) => path.endsWith("/transitions")),
      }
    }),
  )
}

function azureCompletion() {
  return withAzure((azure) =>
    withEnv(ENV, async () => {
      const id = azure.addWorkItem({ title: TITLE, tags: ["makina"] })
      const item = azure.workItem(id)
      const { state: before } = item
      const result = await completeWithoutTransition(
        [
          "[azure]",
          `api_url = "${azure.connection.apiUrl}"`,
          `project = "${PROJECT}"`,
          TOKEN_SETTING,
          "[source]",
          'kind = "azure"',
          'approve = "automatic"',
          'labels = ["makina"]',
        ],
        String(id),
        `${azure.connection.apiUrl}/_workitems/edit/${id}`,
      )
      // Azure writes both state and discussion with PATCH. The discussion accounts for one call.
      return {
        ...result,
        before,
        after: item.state,
        comments: item.history,
        transitions: azure.requests.filter(({ method }) => method === "PATCH").slice(1),
      }
    }),
  )
}

test.each([
  ["Jira", jiraCompletion],
  ["Azure Boards", azureCompletion],
] as const)(
  "%s completes once without changing tracker state when source.done is absent",
  async (_name, run) => {
    const {
      start,
      notices,
      watch,
      record,
      rerun,
      status,
      modelStatus,
      next,
      before,
      after,
      comments,
      transitions,
    } = await run()
    expect(start?.started).toBe(true)
    expect(start?.content).toContain("leaves the tracker state unchanged")
    expect(notices[0]).toContain("is implemented. The tracker state was left unchanged")
    expect(notices[1]).toContain(
      "every plan of it is complete. The tracker state was left unchanged",
    )
    expect(watch).toBeUndefined()
    expect(record).toMatchObject({ state: "completed", completionPosted: true })
    expect(rerun).toMatchObject({ failed: true })
    expect(rerun?.content).toContain("already complete. The tracker state was left unchanged")
    expect(status).toContain("complete. The tracker state was left unchanged")
    expect(modelStatus).not.toContain(TITLE)
    expect(next).toEqual({ kind: "idle" })
    expect(after).toBe(before)
    expect(comments).toEqual([expect.stringContaining("Every plan of this item is complete")])
    expect(transitions).toEqual([])
  },
)

test("a legacy Jira done record prevents readmission without asserting tracker closure", () =>
  withFakeJira(jiraOptions("datacenter"), (jira) =>
    withEnv(ENV, async () => {
      const key = "ABC-7"
      const { root } = await completedFixture(
        jiraSettings(jira.url),
        key,
        `${jira.url}/browse/${key}`,
        "done",
      )
      const lifetime = new PluginLifetime()
      try {
        const result = await startItemIfNamed({ lifetime } as WatchWorkflows, {
          root,
          sessionId: SESSION,
          argument: key,
        })
        expect(result).toEqual({
          failed: true,
          content: `Makina implementation refused: item ${key} is already complete`,
        })
        expect(jira.requests).toEqual([])
      } finally {
        lifetime.end()
        await within(lifetime.settled(), "the test plugin lifetime to end")
      }
    }),
  ))
