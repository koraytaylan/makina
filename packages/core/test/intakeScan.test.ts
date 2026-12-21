/** Bounded tracker scans preserve the watch's place across restarts. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { WORK_FRESH_MS } from "../src/dashboardTracker.ts"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { intakeStep } from "../src/intake.ts"
import { intakeDirectory, saveIntakeRecord } from "../src/intakeRecord.ts"
import { INTAKE_CURSOR } from "../src/intakeScan.ts"
import { itemDigest } from "../src/intakeText.ts"
import { MAX_GET_QUERY_LENGTH } from "../src/jiraSearch.ts"
import { noop } from "../src/noop.ts"
import { nowView } from "../src/nowView.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { gitlabSource } from "../src/sourceGitlab.ts"
import { jiraSource } from "../src/sourceJira.ts"
import type { SourceSettings } from "../src/types.ts"
import { MAX_PAGE_TOKEN_CHARACTERS, type WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { withFakeGitlab } from "./fakeGitlab.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jsonReply } from "./httpServer.ts"
import { fakeReader, INTAKE_LIMITS, LABEL, TOKEN } from "./intakeFixture.ts"
import { NOW, section, inputs as viewInputs } from "./nowViewFixture.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { JIRA_LIMITS, jiraOptions } from "./sourceJiraFixture.ts"

registerPlanningBranchFixtures()

const PAGE_SIZE = 2
const HANDLED = PAGE_SIZE * MAX_SERVICE_PAGES
const NEXT_PAGE = MAX_SERVICE_PAGES + 1
const JQL = "project = ABC"
const LONG_JQL = `${JQL} AND summary ~ "${"a".repeat(MAX_GET_QUERY_LENGTH)}"`

async function handledQueue(source: WorkSource, settings: SourceSettings, keys: string[]) {
  const root = await fixture()
  const reader = fakeReader(root, [{ kind: "declined", cause: "too vague" }])
  await forEachSequentially(keys, (key) =>
    saveIntakeRecord(root, {
      ...source.target,
      key,
      title: "Handled",
      url: `https://example.test/${key}`,
      digest: itemDigest({ title: "Handled", body: "" }),
      attempts: 1,
      state: "blocked",
      cause: "too vague",
    }),
  )
  const inputs = {
    root,
    config: { ...parsedLines('base_branch = "main"'), source: settings },
    source,
    read: reader.read,
    sessionId: "intake-session",
    log: noop,
    notice: () => Promise.resolve(),
    signal: new AbortController().signal,
  }
  const cursor = Bun.file(join(await intakeDirectory(root, source.target), INTAKE_CURSOR))
  return { inputs, reader, cursor }
}

async function readPartialDashboard({ inputs, cursor }: Awaited<ReturnType<typeof handledQueue>>) {
  const saved = await cursor.text()
  const options = {
    config: inputs.config,
    tracker: Promise.resolve({
      target: { ...inputs.source.target, location: inputs.source.name },
      connect: () => Promise.resolve(inputs.source),
    }),
  }
  const work = await loadDashboardWork(inputs.root, { ...options, now: NOW })
  const now = nowView(viewInputs({ work, watch: { kind: "on" } }), NOW)
  const later = { ...options, now: NOW + WORK_FRESH_MS }
  const pending = await loadDashboardWork(inputs.root, { ...later, background: true })
  const refreshed = await loadDashboardWork(inputs.root, later)
  return {
    later,
    observed: {
      nextPage: work?.nextPage,
      more: work?.more,
      error: work?.error,
      items: work?.items.length,
      allBlocked: work?.items.every((item) => item.state === "blocked"),
      hint: now.hint,
      next: section(now, "next"),
      pendingPage: pending?.nextPage,
      refreshing: pending?.refresh !== undefined,
      refreshedPage: refreshed?.nextPage,
      cursorUnchanged: (await cursor.text()) === saved,
    },
  }
}

const PARTIAL_DASHBOARD = {
  nextPage: NEXT_PAGE,
  more: 0,
  error: undefined,
  items: HANDLED,
  allBlocked: true,
  hint: expect.stringContaining(`Page ${NEXT_PAGE} and later`),
  next: undefined,
  pendingPage: NEXT_PAGE,
  refreshing: true,
  refreshedPage: NEXT_PAGE,
  cursorUnchanged: true,
}

test("GitLab resumes after handled issues across restarts and named lookups, then wraps", async () => {
  await withFakeGitlab(
    { project: "group/widgets", token: TOKEN, pageSize: PAGE_SIZE },
    async (gitlab) => {
      const settings: SourceSettings = { kind: "gitlab", approve: "manual", labels: [LABEL] }
      const add = (title: string) => String(gitlab.addIssue({ title, labels: [LABEL] }))
      const keys = Array.from({ length: HANDLED }, () => add("Handled"))
      const key = add("Fresh")
      const source = () => gitlabSource(gitlab.connection, settings, INTAKE_LIMITS)
      const { inputs, reader, cursor } = await handledQueue(source(), settings, keys)
      expect(await intakeStep(inputs)).toEqual({ kind: "scanning", page: NEXT_PAGE })
      expect(gitlab.requests).toHaveLength(MAX_SERVICE_PAGES)
      const saved = await cursor.text()
      expect((await readPartialDashboard({ inputs, reader, cursor })).observed).toEqual(
        PARTIAL_DASHBOARD,
      )
      expect(await intakeStep({ ...inputs, only: "9999" })).toEqual({ kind: "idle" })
      const byTitle = gitlabSource(
        gitlab.connection,
        { ...settings, title: "Fresh" },
        INTAKE_LIMITS,
      )
      await expect(intakeStep({ ...inputs, source: byTitle })).rejects.toThrow(
        `GitLab listed the open issues the source's filter selects on more than ${MAX_SERVICE_PAGES} pages`,
      )
      gitlab.intercept(() => jsonReply({}))
      await expect(intakeStep(inputs)).rejects.toThrow("with a page that is not a list")
      gitlab.intercept(undefined)
      expect(await cursor.text()).toBe(saved)
      expect(reader.requests).toEqual([])
      const before = gitlab.requests.length
      const restarted = { ...inputs, source: source() }
      expect(await intakeStep(restarted)).toMatchObject({ kind: "blocked", item: { key } })
      expect(gitlab.requests[before]?.query).toMatchObject({
        page: String(NEXT_PAGE),
        labels: LABEL,
      })
      expect(await intakeStep(restarted)).toEqual({ kind: "idle" })
      expect(await cursor.exists()).toBe(false)
      expect(await intakeStep(restarted)).toEqual({ kind: "scanning", page: NEXT_PAGE })
      const changed = gitlabSource(gitlab.connection, { labels: ["other"] }, INTAKE_LIMITS)
      expect(await intakeStep({ ...inputs, source: changed })).toEqual({ kind: "idle" })
      expect(gitlab.requests.at(-1)?.query.page).toBeUndefined()
    },
  )
})

test.each([
  ["cloud", "GET", JQL],
  ["cloud", "POST", LONG_JQL],
  ["datacenter", "GET", JQL],
  ["datacenter", "POST", LONG_JQL],
] as const)(
  "Jira %s %s resumes after handled issues and a failed page, then wraps",
  async (deployment, method, jql) => {
    await withFakeJira(jiraOptions(deployment, PAGE_SIZE), async (jira) => {
      const keys = Array.from(
        { length: HANDLED },
        (_, i) => jira.addIssue({ key: `ABC-${i + 1}`, summary: "Handled" }).key,
      )
      const { key } = jira.addIssue({ key: `ABC-${HANDLED + 1}`, summary: "Fresh" })
      const source = (query: string = jql) =>
        jiraSource(jira.connection, { jql: query }, JIRA_LIMITS)
      const { inputs, reader, cursor } = await handledQueue(
        source(),
        { kind: "jira", approve: "manual", jql },
        keys,
      )
      expect(await intakeStep(inputs)).toEqual({ kind: "scanning", page: NEXT_PAGE })
      expect(jira.calls()).toHaveLength(MAX_SERVICE_PAGES)
      const saved = await cursor.text()
      expect(saved).not.toContain(TOKEN)
      expect((await readPartialDashboard({ inputs, reader, cursor })).observed).toEqual(
        PARTIAL_DASHBOARD,
      )
      expect(await intakeStep({ ...inputs, only: "ABC-9999" })).toEqual({ kind: "idle" })
      const restarted = { ...inputs, source: source() }
      const invalid = {
        cloud: { issues: [], nextPageToken: `page-${HANDLED}` },
        datacenter: { issues: [], startAt: 0, total: 0 },
      }
      const expected = {
        cloud: "nextPageToken as a new page cursor",
        datacenter: "startAt as the requested offset",
      }
      jira.replyWith(() => jsonReply(invalid[deployment]))
      await expect(intakeStep(restarted)).rejects.toThrow(expected[deployment])
      expect(await cursor.text()).toBe(saved)
      expect(reader.requests).toEqual([])
      jira.replyWith(undefined)
      const before = jira.calls().length
      expect(await intakeStep(restarted)).toMatchObject({ kind: "blocked", item: { key } })
      expect(jira.calls()[before]?.method).toBe(method)
      expect(await intakeStep(restarted)).toEqual({ kind: "idle" })
      expect(await cursor.exists()).toBe(false)
      expect(await intakeStep(restarted)).toEqual({ kind: "scanning", page: NEXT_PAGE })
      expect(await intakeStep({ ...inputs, source: source(`${jql} AND priority = High`) })).toEqual(
        {
          kind: "scanning",
          page: NEXT_PAGE,
        },
      )
    })
  },
)

test("GitHub's dashboard says that its bounded listing leaves the next page unchecked without moving the watch's cursor", async () => {
  await withFakeGithub(
    { repository: "group/widgets", token: TOKEN, pageSize: PAGE_SIZE },
    async (github) => {
      const settings: SourceSettings = { kind: "github", approve: "manual", labels: [LABEL] }
      const add = (title: string) => String(github.addIssue({ title, labels: [LABEL] }))
      const keys = Array.from({ length: HANDLED }, () => add("Handled"))
      const fresh = github.addIssue({ title: "Fresh", labels: [LABEL] })
      const source = githubSource(github.connection, settings, INTAKE_LIMITS)
      const queue = await handledQueue(source, settings, keys)
      expect(await intakeStep(queue.inputs)).toEqual({ kind: "scanning", page: NEXT_PAGE })
      const { later, observed } = await readPartialDashboard(queue)
      expect(observed).toEqual(PARTIAL_DASHBOARD)
      github.closeIssue(fresh)
      const complete = await loadDashboardWork(queue.inputs.root, {
        ...later,
        now: later.now + WORK_FRESH_MS,
      })
      expect(complete?.nextPage).toBeUndefined()
      expect(complete?.error).toBeUndefined()
      expect(complete?.items).toHaveLength(HANDLED)
    },
  )
})

test.each([
  ["cloud", HANDLED],
  ["cloud", "x".repeat(MAX_PAGE_TOKEN_CHARACTERS + 1)],
  ["datacenter", -1],
  ["datacenter", "wrong"],
] as const)(
  "Jira %s refuses an invalid saved position before any request",
  async (deployment, position) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const source = jiraSource(jira.connection, { jql: JQL }, JIRA_LIMITS)
      const { inputs, reader, cursor } = await handledQueue(
        source,
        { kind: "jira", approve: "manual", jql: JQL },
        ["ABC-1"],
      )
      const saved = JSON.stringify({ key: source.scanKey, page: NEXT_PAGE, cursor: position })
      const path = join(await intakeDirectory(inputs.root, source.target), INTAKE_CURSOR)
      await writeFile(path, saved)
      await expect(intakeStep(inputs)).rejects.toThrow(`invalid intake cursor ${path}`)
      expect(await cursor.text()).toBe(saved)
      expect(jira.requests).toEqual([])
      expect(reader.requests).toEqual([])
    })
  },
)
