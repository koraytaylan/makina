import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type BaseFollow, followRemoteBase, provenMove } from "../src/baseFollow.ts"
import { shellQuote } from "../src/execution.ts"
import { GIT_REFLOG_ACTION_KEY } from "../src/externalKeys.ts"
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
import { sh } from "./execution.ts"
import { withProgramStub } from "./programStub.ts"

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

/** Run a real Git command in the window between the base move and the host's next Git read. */
async function afterBaseMove(root: string, command: string, check: () => Promise<void>) {
  const git = shellQuote((await sh(root, "command -v git")).output.trim())
  const script = [
    'case "$*" in',
    `  *" merge --ff-only "*|*" reset --keep "*) ${git} "$@" || exit`,
    `    unset ${GIT_REFLOG_ACTION_KEY} && exec ${git} ${command} ;;`,
    "esac",
    `exec ${git} "$@"`,
  ]
  await withProgramStub("git", script.join("\n"), check)
}

for (const [method, kind] of [
  ["merge", "forwarded"],
  ["squash", "moved"],
] as const) {
  test(`a switch after a ${method} leaves the new checkout intact and reports the moved base`, async () => {
    const fixture = await deliveredPlan()
    const { root, base } = fixture
    const remoteBase = await mergedRemoteBase(fixture, method)
    await gitOk(root, ["branch", "personal", base])
    await afterBaseMove(root, "switch -q personal", async () => {
      expect(await follow(fixture, remoteBase)).toMatchObject({ kind, to: remoteBase })
    })
    expect(await revParse(root, BASE_REF)).toBe(remoteBase)
    expect(await currentBranch(root)).toBe("personal")
    expect(await revParse(root, "HEAD")).toBe(base)
    expect(await statusClean(root)).toBe(true)
  })

  test(`a user commit after a ${method} stays in place and the changed base is reported`, async () => {
    const fixture = await deliveredPlan()
    const { root } = fixture
    const remoteBase = await mergedRemoteBase(fixture, method)
    await afterBaseMove(root, "commit -q --allow-empty -m personal", async () => {
      await expect(follow(fixture, remoteBase)).rejects.toThrow(
        `after its move to ${shortOid(remoteBase)}`,
      )
    })
    expect(await revParse(root, "HEAD^")).toBe(remoteBase)
    expect(await gitOk(root, ["log", "-1", "--format=%s"])).toBe("personal\n")
    expect(await statusClean(root)).toBe(true)
  })
}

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

/** Hold a staged, an unstaged and an untracked change in files no merge of the fixture changes. */
async function holdUnrelatedChanges(root: string): Promise<string> {
  await writeFile(join(root, "file.txt"), "unstaged\n")
  await writeFile(join(root, "staged.txt"), "staged\n")
  await gitOk(root, ["add", "staged.txt"])
  await writeFile(join(root, "untracked.txt"), "untracked\n")
  return gitOk(root, ["status", "--porcelain=v1", "--untracked-files=all"])
}

test("a merge-commit merge fast-forwards past unrelated staged, unstaged and untracked changes and leaves them as they were", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  const held = await holdUnrelatedChanges(fixture.root)
  expect(await follow(fixture, remoteBase)).toEqual({ kind: "forwarded", to: remoteBase })
  expect(await revParse(fixture.root, "HEAD")).toBe(remoteBase)
  expect(await gitOk(fixture.root, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe(
    held,
  )
  expect(await readFile(join(fixture.root, "file.txt"), "utf8")).toBe("unstaged\n")
  expect(await gitOk(fixture.root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
})

test("a squash merge moves the base past unrelated unstaged and untracked changes and leaves them as they were", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await writeFile(join(fixture.root, "file.txt"), "unstaged\n")
  await writeFile(join(fixture.root, "untracked.txt"), "untracked\n")
  const held = await gitOk(fixture.root, ["status", "--porcelain=v1", "--untracked-files=all"])
  expect(await follow(fixture, remoteBase)).toMatchObject({ kind: "moved", to: remoteBase })
  expect(await revParse(fixture.root, "HEAD")).toBe(remoteBase)
  expect(await gitOk(fixture.root, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe(
    held,
  )
  expect(await readFile(join(fixture.root, "file.txt"), "utf8")).toBe("unstaged\n")
})

test("a fast-forward that changes a file holding an uncommitted change refuses, names it and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "merge")
  await gitOk(fixture.root, ["reset", "-q", "--hard", fixture.base])
  await writeFile(join(fixture.root, "task.txt"), "mine\n")
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toContain("has uncommitted changes in 1 file")
  expect(reason).toContain("(task.txt)")
  expect(reason).toEndWith("nothing changed")
})

test("a proven move that changes a file holding an uncommitted change refuses, names it and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await writeFile(join(fixture.root, "other.txt"), "untracked, and added by the merge\n")
  await writeFile(join(fixture.root, "task.txt"), "untracked, and added by the merge\n")
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toContain(`the base checkout ${fixture.root} has uncommitted changes in 2 files`)
  expect(reason).toContain("(other.txt, task.txt)")
  expect(reason).toEndWith("nothing changed")
})

test("a staged change refuses the proven move, which would unstage it, and changes nothing", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await writeFile(join(fixture.root, "staged.txt"), "staged\n")
  await gitOk(fixture.root, ["add", "staged.txt"])
  const { reason, unchanged } = await refusal(fixture, remoteBase)
  expect(unchanged).toBe(true)
  expect(reason).toBe(
    `the base checkout ${fixture.root} has staged changes, which the move to ${shortOid(remoteBase)} would unstage; commit or unstage them; nothing changed`,
  )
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

test("a commit made on the base after its commits were proven refuses the reset before it runs", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  const later = await commitFile(fixture.root, "second.txt", "approve 0002-other")
  expect(await staleMove(fixture, fixture.approval, remoteBase)).toEqual({
    outcome: {
      kind: "refused",
      reason: `main moved from ${shortOid(fixture.approval)} to ${shortOid(later)} in the base checkout ${fixture.root}; nothing changed`,
    },
    unchanged: true,
  })
})

test("a checkout that left the base branch after its commits were proven refuses the reset before it runs", async () => {
  const fixture = await deliveredPlan()
  const remoteBase = await mergedRemoteBase(fixture, "squash")
  await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
  const { outcome, unchanged } = await staleMove(fixture, fixture.approval, remoteBase)
  expect(outcome).toEqual({
    kind: "refused",
    reason: `the base checkout ${fixture.root} is on branch elsewhere, not main; nothing changed`,
  })
  expect(unchanged).toBe(true)
})
