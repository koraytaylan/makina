import { afterEach, expect, setSystemTime, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS, TRACKER_RETRY_MS } from "../src/backoff.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { NOT_FOUND } from "./httpServer.ts"
import { admittedIssue, intakeHarness, intakeSource, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { required } from "./required.ts"

registerPlanningBranchFixtures()
afterEach(() => setSystemTime())

const GITHUB = { repository: REPOSITORY, token: TOKEN }

function cycle(github: FakeGithub) {
  const parent = admittedIssue(github, "Parent")
  const first = github.addIssue({ title: "First", parent })
  const second = github.addIssue({ title: "Second", parent })
  github.setBlockers(first, [{ number: second }])
  github.setBlockers(second, [{ number: first }])
  return { parent, first, second }
}

test("a GitHub cycle rechecks only dependencies with backoff and recovers after an edge alone is removed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { parent, first, second } = cycle(github)
    const { inputs, record, reader } = await intakeHarness(github, {
      script: [{ kind: "ready", slug: "unblocked" }],
      approve: "manual",
    })
    const start = Date.now()
    setSystemTime(start)
    const cause = `sub-items wait for each other in a cycle: ${first} -> ${second} -> ${first}`
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      cause: expect.stringContaining(cause),
    })
    const at = start + TRACKER_RETRY_MS
    expect(await record(parent)).toMatchObject({
      state: "blocked",
      attempts: 0,
      cycleCheck: { at, failures: 1 },
    })
    const posted = github.comments(parent)
    expect(posted).toHaveLength(1)
    const reads = (suffix: string) =>
      github.requests.filter(({ path, method }) => method === "GET" && path.endsWith(suffix))
    const blockers = () => reads("/blocked_by")
    const parts = 2
    const checks = 3
    const restarted = { ...inputs, source: intakeSource(github) }
    setSystemTime(at - 1)
    expect(await intakeStep(restarted)).toEqual({ kind: "idle" })
    expect(blockers()).toHaveLength(parts)
    setSystemTime(at)
    expect(await intakeStep(restarted)).toEqual({ kind: "idle" })
    expect(blockers()).toHaveLength(parts * 2)
    const next = at + 2 * TRACKER_RETRY_MS
    expect((await record(parent))?.cycleCheck).toEqual({ at: next, failures: 2 })
    expect(reader.requests).toEqual([])
    expect(github.comments(parent)).toEqual(posted)
    expect(reads("/comments")).toEqual([])
    github.setBlockers(first, [])
    setSystemTime(next)
    expect(await intakeStep(restarted)).toMatchObject({ kind: "awaiting-approval" })
    expect(blockers()).toHaveLength(parts * checks)
    expect(reader.requests).toHaveLength(1)
    expect(reader.requests[0]?.item.parts?.[1]?.blockedBy).toEqual([String(first)])
    expect(reader.requests[0]?.item.comments).toBeUndefined()
    expect((await record(parent))?.cycleCheck).toBeUndefined()
  })
})

test("loss of dependency support cannot clear a known cycle and a person can retry immediately", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { parent, first } = cycle(github)
    const { inputs, record, reader } = await intakeHarness(github, {
      script: [{ kind: "declined", cause: "Already done." }],
    })
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    const blocked = required(await record(parent), "block")
    const posted = github.comments(parent)
    github.refuseDependencies(NOT_FOUND)
    const named = { ...inputs, only: String(parent) }
    expect(await intakeStep(named)).toMatchObject({
      kind: "deferred",
      retry: {
        cause: expect.stringContaining(
          `GitHub could not verify the dependency cycle of issue #${parent}`,
        ),
      },
    })
    expect(await record(parent)).toMatchObject(blocked)
    expect(github.comments(parent)).toEqual(posted)
    expect(reader.requests).toEqual([])
    github.refuseDependencies(undefined)
    github.setBlockers(first, [])
    expect(await intakeStep(named)).toMatchObject({ kind: "blocked", cause: "Already done." })
    expect(reader.requests).toHaveLength(1)
    expect((await record(parent))?.cycleCheck).toBeUndefined()
    setSystemTime(Date.now() + MAX_TRACKER_RETRY_MS)
    const before = github.requests.length
    expect(await intakeStep(inputs)).toEqual({ kind: "idle" })
    expect(github.requests.slice(before).some(({ path }) => path.endsWith("/blocked_by"))).toBe(
      false,
    )
  })
})

test("invalid cycle checks cannot overwrite a blocked record and the delay is capped", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { parent } = cycle(github)
    const { inputs, root, record } = await intakeHarness(github)
    const now = Date.now()
    setSystemTime(now)
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    const blocked = required(await record(parent), "cycle")
    const failures = 20
    const cycleCheck = { at: now, failures }
    await expect(
      saveIntakeRecord(root, { ...blocked, state: "planning", cycleCheck }),
    ).rejects.toThrow("cycle check without a blocked GitHub item")
    await expect(
      saveIntakeRecord(root, { ...blocked, cycleCheck: { at: now, failures: 0 } }),
    ).rejects.toThrow("cycleCheck is not")
    const extra = { ...cycleCheck, extra: true }
    await expect(saveIntakeRecord(root, { ...blocked, cycleCheck: extra })).rejects.toThrow(
      "cycleCheck is not",
    )
    expect(await record(parent)).toEqual(blocked)
    await saveIntakeRecord(root, { ...blocked, cycleCheck })
    expect(await intakeStep(inputs)).toEqual({ kind: "idle" })
    expect((await record(parent))?.cycleCheck?.at).toBe(now + MAX_TRACKER_RETRY_MS)
  })
})
