import { expect, test } from "bun:test"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { answerDeliveredPlan } from "../src/deliveryStart.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { branchExists, branchHead, resolveRevision } from "../src/gitRepository.ts"
import {
  changeOnForge,
  commitFile,
  foreignChange,
  forgeClone,
  type MergeMethod,
  mergeOnForge,
  pushToRequest,
} from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  refusedSettlement,
  reviewFixture,
  savedRun,
  settled,
  TOKEN,
  TOKEN_VARIABLE,
  unheldChangesRefusal,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { required } from "./required.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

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

/**
 * Settle a request `method` merged: what the settlement left, and what a landing must leave. With
 * `named` false the forge names no merge commit, as github.com answers every merge.
 */
function landedBy(method: MergeMethod, named = true) {
  return withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const commit = await mergeOnForge(fixture, method)
    let mergedAs = ""
    if (named) {
      github.merge(fixture.number, commit)
      mergedAs = ` as ${shortOid(commit)}`
    } else {
      github.merge(fixture.number)
    }
    const actual = await settled(fixture)
    const expected = {
      report: `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged${mergedAs}; main is now at ${shortOid(commit)} (${LANDED_NOTES[method]})`,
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

test("a merge commit the forge does not name lands the plan once the remote base holds it", async () => {
  const { actual, expected } = await landedBy("merge", false)
  expect(actual).toEqual(expected)
})

test("a squash merge the forge names no commit of lands the plan once the remote base holds its changes", async () => {
  const { actual, expected } = await landedBy("squash", false)
  expect(actual).toEqual(expected)
})

test("a rebase merge the forge names no commit of lands the plan once the remote base holds its changes", async () => {
  const { actual, expected } = await landedBy("rebase", false)
  expect(actual).toEqual(expected)
})

test("a squash merge still lands after a later commit on the remote base changed the plan's own lines", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await mergeOnForge(fixture, "squash")
    const later = await changeOnForge(fixture, "task.txt", "someone else's rewrite of the task")
    github.merge(fixture.number)
    const outcome = await settled(fixture)
    expect([outcome.phase, outcome.head, outcome.branch]).toEqual(["landed", later, false])
  })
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

test("a merged request whose plan branch moved past the merged head lands the plan and keeps that branch, and the report counts its commits", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { planBranch } = fixture.checkpoint
    // A resume corrected the plan after its delivery, and its own delivery found the request merged
    // and pushed nothing: the correction is on the local plan branch alone.
    const corrected = await commitFile(fixture.worktree, "correction.txt", "a correction")
    const stopReason = "this plan was delivered as pull request 1, which is merged"
    await saveCheckpoint(fixture.root, { ...fixture.checkpoint, phase: "stopped", stopReason })
    const commit = shortOid(await merged(fixture, "merge"))
    const answer = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      answerDeliveredPlan(fixture.deps),
    )
    expect(answer?.report).toBe(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged as ${commit}; main is now at ${commit} (fast-forwarded); ${planBranch} is kept, because 1 commit on it was not part of the merged pull request`,
    )
    expect((await savedRun(fixture))?.phase).toBe("landed")
    expect(await branchHead(fixture.root, planBranch)).toBe(corrected)
    expect(await pathPresent(fixture.worktree)).toBe(false)
  })
})

test("a merge the forge names no commit of is refused while the remote base is where it was", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.merge(fixture.number)
    expect(await refusedSettlement(fixture)).toEqual({
      report: unheldChangesRefusal(fixture),
      phase: "review",
      unchanged: true,
      worktree: true,
    })
  })
})

test("a merge the forge names no commit of never moves the base to a remote base that lacks its changes", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await foreignChange(await forgeClone(fixture))
    github.merge(fixture.number)
    expect(await refusedSettlement(fixture)).toEqual({
      report: unheldChangesRefusal(fixture),
      phase: "review",
      unchanged: true,
      worktree: true,
    })
    expect(await branchExists(fixture.root, fixture.checkpoint.planBranch)).toBe(true)
  })
})

test("a request merged into another branch than the base is refused, naming both branches", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.retarget(fixture.number, "release")
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    expect(await refusedSettlement(fixture)).toEqual({
      report: `refused: the pull request ${fixture.url} was merged into release, not into main, the base branch of the settings; nothing changed, and plan ${fixture.slug} stays in review`,
      phase: "review",
      unchanged: true,
      worktree: true,
    })
  })
})

test("a merge commit the remote base lacks refuses and leaves the run in review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.merge(fixture.number, fixture.head)
    expect(await refusedSettlement(fixture)).toEqual({
      report: `refused: the pull request ${fixture.url} was merged as ${shortOid(fixture.head)}, which main on the remote origin does not hold: the remote has not caught up, or main was rewound after the merge; nothing changed, and plan ${fixture.slug} stays in review`,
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

test("a forge whose headRef throws still lands merged requests using request.merged when present locally", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const { saveCheckpoint: save } = await import("../src/checkpoint.ts")
    const { azureForge: makeAzure } = await import("../src/forgeAzure.ts")
    const { COMMIT_OID_LENGTH } = await import("./checkpointFixtures.ts")
    await save(fixture.root, {
      ...fixture.checkpoint,
      delivery: { ...fixture.checkpoint.delivery, forge: "azure" },
    })
    const { landMergedRequest } = await import("../src/deliveryMerged.ts")
    const azureForgeInstance = makeAzure(
      { apiUrl: "https://dev.azure.com/org", project: "p", repository: "r", token: TOKEN },
      [],
    )
    const azureHeadRefThrows = () => azureForgeInstance.headRef(fixture.number)
    expect(azureHeadRefThrows).toThrow()
    const report = await landMergedRequest(
      {
        deps: fixture.deps,
        checkpoint: fixture.checkpoint,
        service: {
          kind: "github",
          destination: required(fixture.checkpoint.delivery.destination, "delivery destination"),
          fetchUrl: fixture.remote,
          pushUrl: fixture.remote,
          forge: { ...azureForgeInstance, headRef: azureHeadRefThrows } as never,
        },
        request: {
          state: "merged",
          number: fixture.number,
          url: fixture.url,
          target: "main",
          head: "f".repeat(COMMIT_OID_LENGTH),
          merged: commit,
        },
      },
      fixture.checkpoint,
    )
    expect(report).toStartWith(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged`,
    )
  })
})
