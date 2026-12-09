import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { saveCheckpoint } from "../src/checkpoint.ts"
import {
  ANSWER_SUBJECT_LEAD,
  discardStoppedRound,
  resumeInterruptedRound,
} from "../src/feedbackRoundState.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { GATE_FIX_SUBJECT_LEAD, PLAN_GATE_CORRECTION_SUBJECT } from "../src/planCorrectionRecord.ts"
import { planRepairSubject } from "../src/repair.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  TOKEN,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

/** Commit the new file `file` in `cwd` under `subject`; the commit. */
async function commitFile(cwd: string, file: string, subject: string): Promise<string> {
  await writeFile(join(cwd, file), `${subject}\n`)
  return commitAll(cwd, subject)
}

/** Save that a round of the fixture's run is under way and keeps `kept`. */
async function roundUnderWay(fixture: ReviewFixture, kept: string): Promise<void> {
  fixture.checkpoint.phase = "integrating"
  fixture.checkpoint.delivery.round = { kept }
  await saveCheckpoint(fixture.root, fixture.checkpoint)
}

/** The refusal of a plan branch holding `commit`, which no round made, after `kept`. */
function foreignRefusal(fixture: ReviewFixture, commit: string, kept: string): string {
  const { planBranch } = fixture.checkpoint
  return `refused: ${planBranch} holds the commit ${shortOid(commit)} after ${shortOid(kept)}, which the host did not make in a feedback round, so the host discards nothing there; nothing was changed. Keep what you need from ${planBranch}, return it to ${kept} (in ${fixture.worktree}: git reset --hard ${kept}, then git clean -fd), then run the plan again`
}

/** What both returns of the plan checkout do with the fixture as it stands: each one's refusal, and whether anything changed. */
async function refusedReturns(fixture: ReviewFixture) {
  const before = await checkoutState(fixture.worktree)
  const refusals = [
    await resumeInterruptedRound(fixture.deps, fixture.checkpoint).catch(String),
    await discardStoppedRound(fixture.deps, fixture.checkpoint).catch(String),
  ]
  return {
    refusals,
    unchanged: JSON.stringify(await checkoutState(fixture.worktree)) === JSON.stringify(before),
    round: (await savedRun(fixture))?.delivery?.round,
  }
}

test("the host's own commits of an interrupted round go with its uncommitted edits: the answer, a record repair, a gate's fix and a correction", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await roundUnderWay(fixture, fixture.head)
    const { worktree } = fixture
    await commitFile(worktree, "answer.txt", `${ANSWER_SUBJECT_LEAD}feedback round 1 of 5`)
    await commitFile(worktree, "record.txt", planRepairSubject(fixture.slug))
    await commitFile(worktree, "fix.txt", `${GATE_FIX_SUBJECT_LEAD}'style'`)
    await commitFile(worktree, "correction.txt", PLAN_GATE_CORRECTION_SUBJECT)
    await writeFile(join(worktree, "unsaved.txt"), "unsaved\n")
    expect(await resumeInterruptedRound(fixture.deps, fixture.checkpoint)).toEqual({ kind: "look" })
    expect(await checkoutState(worktree)).toMatchObject({ head: fixture.head, clean: true })
    const saved = await savedRun(fixture)
    expect([saved?.phase, saved?.delivery?.round]).toEqual(["review", undefined])
  })
})

test("a person's commit after the commit a round keeps is refused with that commit and what to run, and nothing is changed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await roundUnderWay(fixture, fixture.head)
    const { worktree } = fixture
    await commitFile(worktree, "answer.txt", `${ANSWER_SUBJECT_LEAD}feedback round 1 of 5`)
    const mine = await commitFile(worktree, "mine.txt", "feat: my own change")
    await commitFile(worktree, "fix.txt", `${GATE_FIX_SUBJECT_LEAD}'style'`)
    await writeFile(join(worktree, "unsaved.txt"), "unsaved\n")
    const refusal = `Error: ${foreignRefusal(fixture, mine, fixture.head)}`
    expect(await refusedReturns(fixture)).toEqual({
      refusals: [refusal, refusal],
      unchanged: true,
      round: { kept: fixture.head },
    })
  })
})

test("a merge after the commit a round keeps is refused, though every commit it brings is under one of the host's subjects", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await roundUnderWay(fixture, fixture.head)
    const { worktree } = fixture
    await gitOk(worktree, ["checkout", "-q", "-b", "side"])
    await commitFile(worktree, "side.txt", `${GATE_FIX_SUBJECT_LEAD}'style'`)
    await gitOk(worktree, ["checkout", "-q", fixture.checkpoint.planBranch])
    await gitOk(worktree, ["merge", "-q", "--no-ff", "-m", PLAN_GATE_CORRECTION_SUBJECT, "side"])
    const merge = (await checkoutState(worktree)).head
    const refusal = `Error: ${foreignRefusal(fixture, merge, fixture.head)}`
    expect(await refusedReturns(fixture)).toEqual({
      refusals: [refusal, refusal],
      unchanged: true,
      round: { kept: fixture.head },
    })
  })
})
