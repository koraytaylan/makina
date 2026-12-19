import { expect, spyOn, test } from "bun:test"
import { acquireLock } from "../src/checkpointLock.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { branchHead, revParse } from "../src/gitRepository.ts"
import { commitFile, mergeOnForge, repositoryState } from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  startAnswer,
  stopRun,
  TOKEN,
  unchangedStart,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

async function stopAfterGates(fixture: ReviewFixture, answer = "feedback answer") {
  const kept = await commitFile(fixture.worktree, "answer.txt", answer)
  fixture.checkpoint.delivery.feedbackStopped = true
  fixture.checkpoint.delivery.round = { kept, gated: true, cursor: "2026-01-02T00:00:00Z" }
  await stopRun(fixture)
  return kept
}

test("only a named start lands a verified merge after a stopped push and keeps the excluded answer and later commits", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const answer = await stopAfterGates(fixture)
    const tip = await commitFile(fixture.worktree, "other.txt", "a person's work")
    const merged = await mergeOnForge(fixture, "squash")
    github.merge(fixture.number, merged)
    const asked = github.requests.length
    const left = { answered: expect.stringContaining("left for you"), unchanged: true }
    expect(await unchangedStart(fixture, { byMode: true })).toEqual(left)
    expect(await unchangedStart(fixture, { byMode: true, withoutRound: true })).toEqual(left)
    expect(github.requests).toHaveLength(asked)
    const report = await startAnswer(fixture)
    expect(report).toStartWith(`completed: plan ${fixture.slug}`)
    expect(report).toContain(`did not include feedback answer ${shortOid(answer)}`)
    expect(report).toContain(fixture.checkpoint.planBranch)
    expect(await revParse(fixture.root, "HEAD")).toBe(merged)
    expect(await branchHead(fixture.root, fixture.checkpoint.planBranch)).toBe(tip)
    expect(await revParse(fixture.worktree, "HEAD")).toBe(tip)
    expect(await branchHead(fixture.remote, fixture.checkpoint.planBranch)).toBe(fixture.head)
    expect(github.requests.slice(asked).map(({ method }) => method)).toEqual(["GET"])
    const saved = await savedRun(fixture)
    expect(saved?.phase).toBe("landed")
    expect(saved?.stopReason).toBeUndefined()
    expect(saved?.delivery).toEqual({
      ...fixture.checkpoint.delivery,
      rounds: 1,
      round: undefined,
      feedbackStopped: undefined,
    })
  })
})

test("a gated answer stays stopped when the merge cannot be proven or the run is locked", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopAfterGates(fixture)
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    github.merge(fixture.number, fixture.head)
    expect(await unchangedStart(fixture)).toEqual({
      answered: expect.stringContaining("does not hold"),
      unchanged: true,
    })
    const release = await acquireLock(fixture.root, fixture.slug)
    try {
      expect(await unchangedStart(fixture)).toEqual({
        answered: expect.stringContaining("stays stopped"),
        unchanged: true,
      })
    } finally {
      await release()
    }
  })
})

test("a named start does not lose track of a gated answer missing from the plan branch", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopAfterGates(fixture)
    const merge = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, merge)
    fixture.checkpoint.delivery.round = {
      gated: true,
      kept: await commitFile(fixture.root, "other.txt", "elsewhere"),
    }
    await stopRun(fixture)
    expect(await unchangedStart(fixture)).toEqual({
      answered: expect.stringContaining("does not hold the saved feedback answer"),
      unchanged: true,
    })
  })
})

test("a changed answer under the lock cancels the named settlement", async () => {
  const checkpointModule = await import("../src/checkpoint.ts")
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopAfterGates(fixture)
    const stale = await savedRun(fixture)
    await stopAfterGates(fixture, "replacement answer")
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    const current = await savedRun(fixture)
    const before = await repositoryState(fixture.root)
    const load = spyOn(checkpointModule, "loadCheckpoint").mockResolvedValueOnce(stale)
    try {
      expect(await startAnswer(fixture)).toContain("changed during the request check")
      expect(await savedRun(fixture)).toEqual(current)
      expect(await repositoryState(fixture.root)).toBe(before)
    } finally {
      load.mockRestore()
    }
  })
})

test("a stop while announcing the base move leaves the gated answer and the base unchanged", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const fixture = await reviewFixture(github, {
      signal: controller.signal,
      onPost: (text) => {
        if (text.startsWith("Bringing")) {
          controller.abort(new Error("stop requested by /makina-stop-plan"))
        }
      },
    })
    await stopAfterGates(fixture)
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    expect(await unchangedStart(fixture)).toEqual({
      answered: expect.stringContaining("stays stopped"),
      unchanged: true,
    })
  })
})

test("a push that reached the request before the stop is reported as included", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const answer = await stopAfterGates(fixture)
    const branch = fixture.checkpoint.planBranch
    await gitOk(fixture.root, ["push", "-q", fixture.remote, branch])
    github.pushBranch(branch, answer)
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    expect(await startAnswer(fixture)).toContain(
      `already included feedback answer ${shortOid(answer)}`,
    )
    expect(await branchHead(fixture.root, branch)).toBe(answer)
    expect((await savedRun(fixture))?.phase).toBe("landed")
  })
})
