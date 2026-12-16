import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS, TRACKER_RETRY_MS } from "../src/backoff.ts"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { withEnv } from "./env.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { NOT_FOUND, SERVICE_UNAVAILABLE, UNAUTHORIZED } from "./httpServer.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  intakeSource,
  LABEL,
  REPOSITORY,
  TOKEN,
  TOKEN_VARIABLE,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { required } from "./required.ts"

registerPlanningBranchFixtures()
afterEach(() => setSystemTime())

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const DECLINED = { kind: "declined", cause: "Already done." } as const

test("a persistent sub-issue mismatch defers only its parent, backs off across sources and stays visible until recovery", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const parent = admittedIssue(github, "Partial")
    const child = github.addIssue({ title: "Visible", parent, labels: [LABEL] })
    github.issue(parent).reportedSubIssues = 2
    const other = admittedIssue(github, "Independent")
    const { root, inputs, record, reader, notices } = await intakeHarness(github, {
      script: [DECLINED, DECLINED],
    })
    const start = Date.now()
    setSystemTime(start)
    const watch = { ...inputs, skipInProgress: true }
    expect(await intakeStep(watch)).toMatchObject({ kind: "blocked", item: { key: String(other) } })
    const at = start + TRACKER_RETRY_MS
    const cause = `GitHub reports 2 sub-issues for issue #${parent} but listed 1 after a refresh.`
    expect(await record(parent)).toMatchObject({
      state: "deferred",
      attempts: 0,
      partsRetry: { at, failures: 1, cause: expect.stringContaining(cause) },
    })
    expect(notices.join("\n")).toContain(cause)
    expect(github.comments(parent)).toEqual([])
    expect(github.comments(child)).toEqual([])
    expect(await record(child)).toBeUndefined()
    expect(reader.requests.map(({ item }) => item.key)).toEqual([String(other)])
    const work = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      loadDashboardWork(root, { config: inputs.config }),
    )
    const deferred = work?.items.find(({ key }) => key === String(parent))
    expect(deferred?.state).toBe("deferred")
    expect(deferred?.cause).toContain(new Date(at).toISOString())
    expect(deferred?.cause).toContain(cause)
    const restarted = { ...watch, source: intakeSource(github) }
    const requests = () => github.requests.filter(({ path }) => path.endsWith("/sub_issues"))
    setSystemTime(at - 1)
    expect(await intakeStep(restarted)).toMatchObject({ kind: "deferred" })
    expect(requests()).toHaveLength(2)
    setSystemTime(at)
    expect(await intakeStep(restarted)).toMatchObject({ kind: "deferred" })
    const readsPerAttempt = 2
    expect(requests()).toHaveLength(2 * readsPerAttempt)
    const next = at + 2 * TRACKER_RETRY_MS
    expect((await record(parent))?.partsRetry).toMatchObject({ at: next, failures: 2 })
    github.issue(parent).reportedSubIssues = 1
    setSystemTime(next)
    expect(await intakeStep(restarted)).toMatchObject({
      kind: "blocked",
      item: { key: String(parent) },
    })
    expect((await record(parent))?.partsRetry).toBeUndefined()
    expect(reader.requests.at(-1)?.item.parts?.map(({ key }) => key)).toEqual([String(child)])
  })
})

test("incomplete dependencies defer only the parent before a claim or reading", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const parent = admittedIssue(github, "Incomplete")
    const first = github.addIssue({ title: "First", parent })
    const second = github.addIssue({ title: "Second", parent })
    github.issue(first).dependenciesStatus = NOT_FOUND
    github.setBlockers(second, [{ number: first }])
    const other = admittedIssue(github, "Independent")
    const { inputs, notices, reader, record } = await intakeHarness(github, {
      script: [DECLINED, DECLINED],
    })
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      item: { key: String(other) },
    })
    const cause = `GitHub listed dependencies for only some open sub-issues of issue #${parent}`
    const saved = required(await record(parent), "deferred parent")
    expect(saved).toMatchObject({
      state: "deferred",
      attempts: 0,
      partsRetry: { cause: expect.stringContaining(cause) },
    })
    expect(notices.join("\n")).toContain(cause)
    expect(github.comments(parent)).toEqual([])
    expect(reader.requests.map(({ item }) => item.key)).toEqual([String(other)])
    github.issue(first).dependenciesStatus = undefined
    setSystemTime(required(saved.partsRetry, "retry").at)
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      item: { key: String(parent) },
    })
    expect(reader.requests.at(-1)?.item.parts?.[1]?.blockedBy).toEqual([String(first)])
    expect((await record(parent))?.partsRetry).toBeUndefined()
  })
})

test("an explicit retry skips the capped delay, a scoped poll does not", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const parent = admittedIssue(github, "Partial")
    github.issue(parent).reportedSubIssues = 1
    const other = admittedIssue(github, "Other")
    const { root, inputs, record } = await intakeHarness(github, { script: [DECLINED] })
    const only = String(parent)
    const start = Date.now()
    setSystemTime(start)
    expect(await intakeStep({ ...inputs, only })).toMatchObject({ kind: "deferred" })
    const saved = required(await record(parent), "deferred item")
    const previous = required(saved.partsRetry, "retry")
    const failures = 20
    await saveIntakeRecord(root, { ...saved, partsRetry: { ...previous, failures } })
    expect(await intakeStep({ ...inputs, only, retryClose: "now" })).toMatchObject({
      kind: "deferred",
    })
    expect((await record(parent))?.partsRetry?.at).toBe(start + MAX_TRACKER_RETRY_MS)
    github.issue(parent).reportedSubIssues = 0
    expect(await intakeStep({ ...inputs, only, retryClose: "first" })).toMatchObject({
      kind: "deferred",
    })
    expect(await intakeStep({ ...inputs, only })).toMatchObject({ kind: "blocked" })
    expect((await record(parent))?.partsRetry).toBeUndefined()
    expect(await record(other)).toBeUndefined()
  })
})

test("authentication, transport, server and unclassified hydration failures still suspend the queue", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const first = admittedIssue(github, "First")
    const second = admittedIssue(github, "Second")
    const { inputs, record, reader } = await intakeHarness(github)
    const source = { ...inputs.source, withParts: required(inputs.source.withParts, "hydration") }
    const hydrate = spyOn(source, "withParts")
    const failures = [
      new HttpRequestError("GitHub", "status", "bad token", UNAUTHORIZED),
      new HttpRequestError("GitHub", "network", "offline"),
      new HttpRequestError("GitHub", "status", "down", SERVICE_UNAVAILABLE),
      new HttpRequestError("GitHub", "malformed", "invalid JSON"),
      new Error("unexpected"),
    ]
    await forEachSequentially(failures, async (error) => {
      hydrate.mockRejectedValueOnce(error)
      await expect(intakeStep({ ...inputs, source })).rejects.toThrow(error.message)
    })
    expect(hydrate).toHaveBeenCalledTimes(failures.length)
    expect(await record(first)).toBeUndefined()
    expect(await record(second)).toBeUndefined()
    expect(reader.requests).toEqual([])
  })
})

test("a stop during a failed hydration takes precedence and saves no retry", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "First")
    github.issue(issue).reportedSubIssues = 1
    const other = admittedIssue(github, "Other")
    const controller = new AbortController()
    const { inputs, record } = await intakeHarness(github, { signal: controller.signal })
    const hydrate = required(inputs.source.withParts, "hydration")
    const source = { ...inputs.source, withParts: hydrate }
    spyOn(source, "withParts").mockImplementationOnce(async (item, signal) => {
      try {
        return await hydrate(item, signal)
      } finally {
        controller.abort(new Error("stop taking work"))
      }
    })
    await expect(intakeStep({ ...inputs, source })).rejects.toThrow("stop taking work")
    expect(await record(issue)).toBeUndefined()
    expect(await record(other)).toBeUndefined()
  })
})

test("invalid deferrals cannot replace a sound intake record", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add")
    const { root, record } = await intakeHarness(github)
    const approved = approvedRecord(github, issue, "0001-add")
    await saveIntakeRecord(root, approved)
    const partsRetry = { at: 1, failures: 1, cause: "inconsistent" }
    await expect(saveIntakeRecord(root, { ...approved, state: "deferred" })).rejects.toThrow(
      "has no partsRetry",
    )
    await expect(saveIntakeRecord(root, { ...approved, partsRetry })).rejects.toThrow(
      "approved but has a sub-item retry",
    )
    await expect(
      saveIntakeRecord(root, { ...approved, partsRetry: { ...partsRetry, at: -1 } }),
    ).rejects.toThrow("partsRetry is not")
    expect(await record(issue)).toEqual(approved)
  })
})

test("a failed recheck preserves an unchanged block and all prior comment ids", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Blocked")
    const { inputs, record, reader } = await intakeHarness(github, { script: [DECLINED] })
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    const saved = required(await record(issue), "blocked item")
    const posts = github.comments(issue)
    github.issue(issue).reportedSubIssues = 1
    expect((await intakeStep(inputs)).kind).toBe("deferred")
    expect(await record(issue)).toMatchObject(saved)
    const retry = required((await record(issue))?.partsRetry, "retry")
    setSystemTime(retry.at)
    github.issue(issue).reportedSubIssues = 0
    expect(await intakeStep(inputs)).toEqual({ kind: "idle" })
    expect(await record(issue)).toEqual(saved)
    expect(github.comments(issue)).toEqual(posts)
    expect(reader.requests).toHaveLength(1)
  })
})

test("a deferred interrupted reading keeps its attempt count and yields to independent work", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Interrupted")
    const other = admittedIssue(github, "Independent")
    const { inputs, record, reader } = await intakeHarness(github, {
      script: [{ kind: "refused" }, DECLINED, DECLINED],
    })
    await expect(intakeStep(inputs)).rejects.toThrow("reading is already active")
    const saved = required(await record(issue), "interrupted reading")
    github.issue(issue).reportedSubIssues = 1
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      item: { key: String(other) },
    })
    expect(await record(issue)).toMatchObject(saved)
    const retry = required((await record(issue))?.partsRetry, "retry")
    github.issue(issue).reportedSubIssues = 0
    expect((await intakeStep(inputs)).kind).toBe("deferred")
    setSystemTime(retry.at)
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      item: { key: String(issue) },
    })
    expect((await record(issue))?.partsRetry).toBeUndefined()
    expect(reader.requests.map(({ item }) => item.key)).toEqual([String(other), String(issue)])
  })
})
