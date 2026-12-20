import { afterEach, expect, setSystemTime, test } from "bun:test"
import { TRACKER_RETRY_MS } from "../src/backoff.ts"
import { intakeStep } from "../src/intake.ts"
import { TAKEN_COMMENT } from "../src/intakeComments.ts"
import { GONE_STATUS } from "../src/sourceGithubRead.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { jsonReply, NOT_FOUND, UNAUTHORIZED } from "./httpServer.ts"
import { admittedIssue, intakeHarness, intakeSource, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { required } from "./required.ts"

registerPlanningBranchFixtures()
afterEach(() => setSystemTime())

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const DECLINED = { kind: "declined", cause: "Already done." } as const

test("missing GitHub comments keep the claim and yield to another issue even when the retry is due", async () => {
  let missing: number | undefined
  await withFakeGithub(
    {
      ...GITHUB,
      refusal({ method, path }) {
        if (method === "GET" && path.endsWith(`/issues/${missing}/comments`)) {
          return jsonReply({ message: "Not Found" }, NOT_FOUND)
        }
      },
    },
    async (github) => {
      const issue = admittedIssue(github, "Missing comments")
      missing = issue
      const other = admittedIssue(github, "Independent")
      const { inputs, notices, record, reader } = await intakeHarness(github, {
        script: [DECLINED, DECLINED],
      })
      const watch = { ...inputs, skipInProgress: true }
      const start = Date.now()
      setSystemTime(start)
      const at = start + TRACKER_RETRY_MS
      const cause = `GitHub refused GET /repos/${REPOSITORY}/issues/${issue}/comments with ${NOT_FOUND}`
      expect(await intakeStep(watch)).toMatchObject({
        kind: "deferred",
        item: { key: String(issue) },
        retry: { at, failures: 1, cause: expect.stringContaining(cause) },
      })
      expect(notices.join("\n")).toContain(cause)
      const claim = required(github.comments(issue)[0], "claim")
      const saved = required(await record(issue), "claimed issue")
      expect(saved).toMatchObject({ state: "planning", attempts: 0, posted: [String(claim.id)] })
      expect(saved.noted).toHaveLength(1)
      expect(await record(other)).toBeUndefined()
      expect(reader.requests).toEqual([])
      setSystemTime(at)
      const restarted = { ...watch, source: intakeSource(github) }
      expect(await intakeStep(restarted)).toMatchObject({
        kind: "blocked",
        item: { key: String(other) },
      })
      expect(reader.requests.map(({ item }) => item.key)).toEqual([String(other)])
      const next = at + 2 * TRACKER_RETRY_MS
      expect(await record(issue)).toEqual({
        ...saved,
        partsRetry: { ...required(saved.partsRetry, "first retry"), at: next, failures: 2 },
      })
      missing = undefined
      setSystemTime(next - 1)
      expect((await intakeStep(restarted)).kind).toBe("deferred")
      setSystemTime(next)
      expect(await intakeStep(restarted)).toMatchObject({
        kind: "blocked",
        item: { key: String(issue) },
      })
      expect((await record(issue))?.partsRetry).toBeUndefined()
      expect(reader.requests.at(-1)?.item.comments).toBeUndefined()
      expect(github.comments(issue).filter(({ body }) => body === TAKEN_COMMENT)).toEqual([claim])
    },
  )
})

test("a missing sub-issue's comments defer the entire issue but an authentication failure pauses intake", async () => {
  let child: number
  let status: number = GONE_STATUS
  await withFakeGithub(
    {
      ...GITHUB,
      refusal({ method, path }) {
        if (method === "GET" && path.endsWith(`/issues/${child}/comments`)) {
          return jsonReply({}, status)
        }
      },
    },
    async (github) => {
      const parent = admittedIssue(github, "Parent")
      child = github.addIssue({ title: "Child", parent })
      const other = admittedIssue(github, "Independent")
      const { inputs, record, reader } = await intakeHarness(github)
      const watch = { ...inputs, skipInProgress: true }
      const path = `/issues/${child}/comments with`
      expect(await intakeStep(watch)).toMatchObject({
        kind: "deferred",
        item: { key: String(parent) },
        retry: { cause: expect.stringContaining(`${path} ${GONE_STATUS}`) },
      })
      const saved = required(await record(parent), "claim")
      expect(saved.parts).toEqual([String(child)])
      status = UNAUTHORIZED
      setSystemTime(required(saved.partsRetry, "retry").at)
      await expect(intakeStep(watch)).rejects.toThrow(`${path} ${UNAUTHORIZED}`)
      expect(await record(parent)).toMatchObject({
        state: "planning",
        attempts: 0,
        posted: required(saved.posted, "posted ids"),
      })
      expect((await record(parent))?.partsRetry).toBeUndefined()
      expect(await record(other)).toBeUndefined()
      expect(reader.requests).toEqual([])
    },
  )
})

test("a stop during an unavailable comment read preserves the claim and sets no retry", async () => {
  const controller = new AbortController()
  await withFakeGithub(
    {
      ...GITHUB,
      refusal({ method, path }) {
        if (method === "GET" && path.endsWith("/comments")) {
          controller.abort(new Error("stop reading comments"))
          return jsonReply({}, NOT_FOUND)
        }
      },
    },
    async (github) => {
      const issue = admittedIssue(github, "Interrupted")
      const other = admittedIssue(github, "Other")
      const { inputs, record, reader } = await intakeHarness(github, { signal: controller.signal })
      await expect(intakeStep({ ...inputs, skipInProgress: true })).rejects.toThrow(
        "stop reading comments",
      )
      const saved = required(await record(issue), "claim")
      expect(saved.state).toBe("planning")
      expect(saved.partsRetry).toBeUndefined()
      expect(saved.posted).toHaveLength(1)
      expect(await record(other)).toBeUndefined()
      expect(reader.requests).toEqual([])
    },
  )
})
