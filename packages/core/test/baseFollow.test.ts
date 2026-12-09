import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type BaseFollow, fastForward, followRemoteBase, provenMove } from "../src/baseFollow.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { fetchRemoteCommit } from "../src/gitRemote.ts"
import { currentBranch, revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import {
  BASE,
  commitFile,
  type DeliveredPlan,
  deliveredPlan,
  type MergeMethod,
  mergeOnForge,
  reaches,
  repositoryState,
} from "./deliveryFixtures.ts"

const BASE_REF = `refs/heads/${BASE}`

/** The remote base after `method` merged the plan, fetched into the local object store. */
async function mergedRemoteBase(fixture: DeliveredPlan, method: MergeMethod): Promise<string> {
  await mergeOnForge(fixture, method)
  return fetchRemoteCommit(fixture.root, fixture.remote, BASE_REF)
}

function follow(fixture: DeliveredPlan, remoteBase: string): Promise<BaseFollow> {
  return followRemoteBase(fixture.root, {
    baseBranch: BASE,
    remoteBase,
    mergedHead: fixture.head,
  })
}

/** The commits the local base held at `before` that it no longer reaches and the merged head does not hold. */
async function droppedUnmerged(fixture: DeliveredPlan, before: string): Promise<string[]> {
  const head = await revParse(fixture.root, "HEAD")
  const dropped = (await gitOk(fixture.root, ["rev-list", before, "--not", head]))
    .split("\n")
    .filter(Boolean)
  const merged = await Promise.all(
    dropped.map((commit) => reaches(fixture.root, fixture.head, commit)),
  )
  return dropped.filter((_commit, index) => !merged[index])
}

/** Run a follow that must refuse: its reason, and whether the repository is exactly as it was. */
async function refusal(
  fixture: DeliveredPlan,
  remoteBase: string,
): Promise<{ reason: string; unchanged: boolean }> {
  const before = await repositoryState(fixture.root)
  const outcome = await follow(fixture, remoteBase)
  const unchanged = (await repositoryState(fixture.root)) === before
  if (outcome.kind !== "refused") {
    throw new Error(`expected a refusal, got ${outcome.kind}`)
  }
  return { reason: outcome.reason, unchanged }
}

test("a merge-commit merge fast-forwards the local base to the remote base", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  expect(await follow(fixture, remoteBase)).toEqual({ kind: "forwarded", to: remoteBase })
  expect(await revParse(fixture.root, "HEAD")).toBe(remoteBase)
  expect(await currentBranch(fixture.root)).toBe(BASE)
  expect(await statusClean(fixture.root)).toBe(true)
  expect(await reaches(fixture.root, remoteBase, fixture.approval)).toBe(true)
})

test("a squash merge moves the local base to the remote base once its approval commit is proven merged", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  expect(await reaches(fixture.root, remoteBase, fixture.approval)).toBe(false)
  expect(await follow(fixture, remoteBase)).toEqual({
    kind: "moved",
    from: fixture.approval,
    to: remoteBase,
    proven: 1,
  })
  expect(await revParse(fixture.root, "HEAD")).toBe(remoteBase)
  expect(await statusClean(fixture.root)).toBe(true)
  expect(await droppedUnmerged(fixture, fixture.approval)).toEqual([])
})

test("a rebase merge moves the local base to the remote base once its approval commit is proven merged", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "rebase")
  const outcome = await follow(fixture, remoteBase)
  expect(outcome).toEqual({ kind: "moved", from: fixture.approval, to: remoteBase, proven: 1 })
  expect(await revParse(fixture.root, "HEAD")).toBe(remoteBase)
  expect(await statusClean(fixture.root)).toBe(true)
  expect(await droppedUnmerged(fixture, fixture.approval)).toEqual([])
})

test("a local base that already holds the remote base stays where it is", async () => {
  const fixture = await deliveredPlan()
  expect(await follow(fixture, fixture.base)).toEqual({ kind: "current" })
  expect(await revParse(fixture.root, "HEAD")).toBe(fixture.approval)
})

test("a local commit the merged request does not hold refuses the move and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const other = await commitFile(fixture.root, "second.txt", "approve 0002-other")
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toBe(
    `main has 1 local commit that the merged request does not hold, the first ${shortOid(other)} "test: approve 0002-other"; nothing changed: bring main up to date with the remote yourself, then look again`,
  )
  expect(await revParse(fixture.root, "HEAD")).toBe(other)
})

test("an unproven local commit after a merge-commit merge refuses too", async () => {
  const fixture = await deliveredPlan()
  const other = await commitFile(fixture.root, "second.txt", "approve 0002-other")
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toContain(`the first ${shortOid(other)}`)
})

test("a base checkout with uncommitted changes refuses and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await writeFile(join(fixture.root, "approval.txt"), "edited\n")
  await writeFile(join(fixture.root, "staged.txt"), "staged\n")
  await gitOk(fixture.root, ["add", "staged.txt"])
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toBe(`the base checkout ${fixture.root} has uncommitted changes; nothing changed`)
})

test("a base checkout on another branch refuses and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toBe(
    `the base checkout ${fixture.root} is on branch elsewhere, not main; nothing changed`,
  )
})

test("a detached base checkout refuses and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  await gitOk(fixture.root, ["checkout", "-q", "--detach"])
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toBe(
    `the base checkout ${fixture.root} is on a detached HEAD, not main; nothing changed`,
  )
})

/** Run the proven move from `judged`, which the base checkout is no longer at: its outcome, and whether the repository is as it was. */
async function staleMove(fixture: DeliveredPlan, judged: string, remoteBase: string) {
  const before = await repositoryState(fixture.root)
  const target = { baseBranch: BASE, remoteBase, mergedHead: fixture.head }
  const outcome = await provenMove(fixture.root, judged, target)
  return { outcome, unchanged: (await repositoryState(fixture.root)) === before }
}

test("a commit made on the base after its commits were proven is never moved past: the move is undone and refused", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  const later = await commitFile(fixture.root, "second.txt", "approve 0002-other")
  expect(await staleMove(fixture, fixture.approval, remoteBase)).toEqual({
    outcome: {
      kind: "refused",
      reason: `the base checkout ${fixture.root} was at ${shortOid(later)} on branch main when it was moved, not at the ${shortOid(fixture.approval)} of main whose commits were proven, so the move was undone; nothing changed`,
    },
    unchanged: true,
  })
})

test("a checkout that left the base branch after its commits were proven is put back, and the move refused", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
  const { outcome, unchanged } = await staleMove(fixture, fixture.approval, remoteBase)
  expect(outcome).toEqual({
    kind: "refused",
    reason: `the base checkout ${fixture.root} was at ${shortOid(fixture.approval)} on branch elsewhere when it was moved, not at the ${shortOid(fixture.approval)} of main whose commits were proven, so the move was undone; nothing changed`,
  })
  expect(unchanged).toBe(true)
})

/** Run the fast-forward from `judged`, which the base checkout is no longer at: its outcome, and whether the repository is as it was. */
async function staleForward(fixture: DeliveredPlan, judged: string, remoteBase: string) {
  const before = await repositoryState(fixture.root)
  const target = { baseBranch: BASE, remoteBase, mergedHead: fixture.head }
  const outcome = await fastForward(fixture.root, judged, target)
  return { outcome, unchanged: (await repositoryState(fixture.root)) === before }
}

test("a checkout that left the base branch after its fast-forward was judged is put back: no other branch is forwarded", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
  expect(await staleForward(fixture, fixture.approval, remoteBase)).toEqual({
    outcome: {
      kind: "refused",
      reason: `the base checkout ${fixture.root} was at ${shortOid(fixture.approval)} on branch elsewhere when it was moved, not at the ${shortOid(fixture.approval)} of main whose commits were proven, so the move was undone; nothing changed`,
    },
    unchanged: true,
  })
  expect(await revParse(fixture.root, "refs/heads/elsewhere")).toBe(fixture.approval)
})

test("a base that was moved to another commit after its fast-forward was judged is put back there, and the move refused", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  // The person took the approval off the base again: a fast-forward from there was never judged.
  await gitOk(fixture.root, ["reset", "-q", "--keep", fixture.base])
  expect(await staleForward(fixture, fixture.approval, remoteBase)).toEqual({
    outcome: {
      kind: "refused",
      reason: `the base checkout ${fixture.root} was at ${shortOid(fixture.base)} on branch main when it was moved, not at the ${shortOid(fixture.approval)} of main whose commits were proven, so the move was undone; nothing changed`,
    },
    unchanged: true,
  })
})

test("a fast-forward Git refuses changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  // After a squash the local base is no ancestor of the remote base, so Git itself refuses.
  const { outcome, unchanged } = await staleForward(fixture, fixture.approval, remoteBase)
  expect(outcome.kind).toBe("refused")
  expect(unchanged).toBe(true)
})
