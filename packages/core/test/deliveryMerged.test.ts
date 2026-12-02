import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock } from "../src/checkpointLock.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { branchExists, resolveRevision, revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import {
  commitFile,
  type MergeMethod,
  mergeOnForge,
  pushToRequest,
  repositoryState,
} from "./deliveryFixtures.ts"
import {
  follow,
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  TOKEN,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

/** What a merged settlement left: its report, the saved run, the base and the plan's leftovers. */
async function settled(fixture: ReviewFixture) {
  const report = await follow(fixture)
  const saved = await savedRun(fixture)
  return {
    report,
    phase: saved?.phase,
    delivery: saved?.delivery,
    head: await revParse(fixture.root, "HEAD"),
    clean: await statusClean(fixture.root),
    worktree: await pathPresent(fixture.worktree),
    branch: await branchExists(fixture.root, fixture.checkpoint.planBranch),
  }
}

/** Merge the fixture's request on the forge by `method` and tell the fake GitHub; the merge commit. */
async function merged(fixture: ReviewFixture, method: MergeMethod): Promise<string> {
  const commit = await mergeOnForge(fixture, method)
  fixture.github.merge(fixture.number, commit)
  return commit
}

const LANDED_NOTES: Readonly<Record<MergeMethod, string>> = {
  merge: "fast-forwarded",
  squash: "moved to the remote base: its 1 local commit was part of the merged request",
  rebase: "moved to the remote base: its 1 local commit was part of the merged request",
}

/** Settle a request `method` merged: what the settlement left, and what a landing must leave. */
function landedBy(method: MergeMethod) {
  return withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const commit = await merged(fixture, method)
    const actual = await settled(fixture)
    const expected = {
      report: `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged as ${shortOid(commit)}; main is now at ${shortOid(commit)} (${LANDED_NOTES[method]})`,
      phase: "landed" as const,
      delivery: fixture.checkpoint.delivery,
      head: commit,
      clean: true,
      worktree: false,
      branch: false,
    }
    return { actual, expected }
  })
}

test("a request merged with a merge commit lands the plan by fast-forward", async () => {
  const { actual, expected } = await landedBy("merge")
  expect(actual).toEqual(expected)
})

test("a squash-merged request lands the plan by the proven move", async () => {
  const { actual, expected } = await landedBy("squash")
  expect(actual).toEqual(expected)
})

test("a rebase-merged request lands the plan by the proven move", async () => {
  const { actual, expected } = await landedBy("rebase")
  expect(actual).toEqual(expected)
})

test("a request whose head someone else pushed lands from the forge's own head ref", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const pushed = await pushToRequest(fixture, fixture.number)
    github.pushBranch(fixture.checkpoint.planBranch, pushed)
    expect(await resolveRevision(fixture.root, `${pushed}^{commit}`)).toBeUndefined()
    const commit = await mergeOnForge(fixture, "squash", `refs/pull/${fixture.number}/head`)
    github.merge(fixture.number, commit)
    const outcome = await settled(fixture)
    expect(outcome.phase).toBe("landed")
    expect(outcome.head).toBe(commit)
    expect(await resolveRevision(fixture.root, `${pushed}^{commit}`)).toBe(pushed)
  })
})

/** Settle a merged request that must be refused, and what it left. */
async function refusedSettlement(fixture: ReviewFixture) {
  const before = await repositoryState(fixture.root)
  const report = await follow(fixture)
  return {
    report,
    phase: (await savedRun(fixture))?.phase,
    unchanged: (await repositoryState(fixture.root)) === before,
    worktree: await pathPresent(fixture.worktree),
  }
}

test("a merge commit the remote base lacks refuses and leaves the run in review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.merge(fixture.number, fixture.head)
    expect(await refusedSettlement(fixture)).toEqual({
      report: `refused: the pull request ${fixture.url} was merged as ${shortOid(fixture.head)}, which main on the remote origin does not hold: it was merged into another branch, or the remote has not caught up; nothing changed, and plan ${fixture.slug} stays in review`,
      phase: "review",
      unchanged: true,
      worktree: true,
    })
  })
})

test("another plan's live run refuses the landing and leaves the run in review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await merged(fixture, "merge")
    const release = await acquireLock(fixture.root, "0002-other")
    try {
      expect(await refusedSettlement(fixture)).toEqual({
        report: `refused: plan 0002-other has a live run, which pinned main when it started; plan ${fixture.slug} lands once that run has ended, when /makina-implement ${fixture.slug} looks again; nothing changed, and plan ${fixture.slug} stays in review`,
        phase: "review",
        unchanged: true,
        worktree: true,
      })
    } finally {
      await release()
    }
  })
})

test("a dirty base checkout refuses the landing and changes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await merged(fixture, "squash")
    await writeFile(join(fixture.root, "approval.txt"), "edited\n")
    expect(await refusedSettlement(fixture)).toEqual({
      report: `refused: plan ${fixture.slug} cannot land yet: the base checkout ${fixture.root} has uncommitted changes; nothing changed; plan ${fixture.slug} stays in review`,
      phase: "review",
      unchanged: true,
      worktree: true,
    })
  })
})

test("a base checkout on another branch refuses the landing and changes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await merged(fixture, "merge")
    await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
    const outcome = await refusedSettlement(fixture)
    expect(outcome.report).toContain("is on branch elsewhere, not main; nothing changed")
    expect([outcome.phase, outcome.unchanged]).toEqual(["review", true])
  })
})

test("an unproven local commit refuses the landing and changes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const other = await commitFile(fixture.root, "second.txt", "approve 0002-other")
    await merged(fixture, "squash")
    const outcome = await refusedSettlement(fixture)
    expect(outcome.report).toContain(`the first ${shortOid(other)}`)
    expect(outcome.report).toEndWith("stays in review")
    expect([outcome.phase, outcome.unchanged, outcome.worktree]).toEqual(["review", true, true])
  })
})
