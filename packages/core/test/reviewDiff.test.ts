import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { GIT_LITERAL_PATHSPECS_KEY, GIT_NOGLOB_PATHSPECS_KEY } from "../src/externalKeys.ts"
import { git, gitOk } from "../src/git.ts"
import { diffOmittingLockfiles } from "../src/gitMerge.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import {
  AmbiguousReviewBaseline,
  restartTaskBranch,
  reviewBaseline,
  taskReviewDiff,
} from "../src/reviewDiff.ts"
import { assignEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const PLAN_PATH = "docs/plans/0001-review"
const PAYLOAD_LINES = 6000
const scratch = scratchDirectories("makina-review-diff-")
const repositoryScratch = scratchDirectories("makina-git-")

async function write(root: string, path: string, text: string): Promise<void> {
  await writeFile(join(root, path), text)
}

async function mergeInherited(
  root: string,
  branch: string,
  conflictingSource: boolean,
): Promise<void> {
  const result = await git(root, ["merge", "--no-ff", "--no-commit", branch])
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(result.stderr)
  }
  await write(root, `${PLAN_PATH}/STATUS.md`, "approved repaired record\n")
  await write(root, "bun.lock", "approved inherited lock\n")
  if (conflictingSource) {
    await write(root, "shared.ts", "resolved inherited source\n")
  }
  await commitAll(root, "test: recover published changes while preserving first-parent history")
}

async function fixture(options: { thirdBase?: boolean; conflictingSource?: boolean } = {}) {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, PLAN_PATH), { recursive: true })
  await write(root, `${PLAN_PATH}/STATUS.md`, "initial record\n")
  await write(root, "shared.ts", "original source\n")
  await write(root, "bun.lock", "initial lock\n")
  const origin = await commitAll(root, "test: initial baseline")
  await gitOk(root, ["checkout", "-qb", "accepted"])
  await write(
    root,
    "accepted-prerequisite.ts",
    "accepted-prerequisite-marker\n".repeat(PAYLOAD_LINES),
  )
  await write(root, "shared.ts", "accepted corrected source\n")
  await write(root, `${PLAN_PATH}/STATUS.md`, "accepted record\n")
  await write(root, "bun.lock", "accepted lock\n")
  const accepted = await commitAll(root, "test: accepted prerequisite history")
  await gitOk(root, ["checkout", "-qb", "published", origin])
  await write(root, "published-prerequisite.ts", "published prerequisite\n")
  await write(root, `${PLAN_PATH}/STATUS.md`, "repaired record\n")
  await write(root, "bun.lock", "published lock\n")
  if (options.conflictingSource) {
    await write(root, "shared.ts", "different published source\n")
  }
  const published = await commitAll(root, "test: published repair")
  if (options.thirdBase) {
    await gitOk(root, ["checkout", "-qb", "third", origin])
    await write(root, "third-prerequisite.ts", "third prerequisite\n")
    await commitAll(root, "test: independent third common base")
  }
  await gitOk(root, ["checkout", "-qb", "plan", accepted])
  await mergeInherited(root, "published", Boolean(options.conflictingSource))
  if (options.thirdBase) {
    await mergeInherited(root, "third", false)
  }
  await gitOk(root, ["checkout", "-qb", "task", accepted])
  await write(root, "owned.ts", "task-owned implementation\n")
  await write(root, "collateral.ts", "unexpected collateral edit must remain reviewable\n")
  await write(root, "shared.ts", "original source\n")
  await commitAll(root, "test: task changes including a reversion matching another base")
  await mergeInherited(root, "published", Boolean(options.conflictingSource))
  if (options.thirdBase) {
    await mergeInherited(root, "third", false)
  }
  return { root, accepted, published }
}

test("recovery merge bases produce only the actual task delta without hiding collateral or reversions", async () => {
  const { root, published } = await fixture()
  const before = await revParse(root, "HEAD")
  const plan = await revParse(root, "plan")
  const wrong = await diffOmittingLockfiles(root, published, "HEAD")
  expect(wrong).toContain("accepted-prerequisite-marker")
  const result = await taskReviewDiff(root, { planBranch: "plan", planPath: PLAN_PATH })
  expect(result.bases).toHaveLength(2)
  expect(result.diff).toContain("task-owned implementation")
  expect(result.diff).toContain("unexpected collateral edit must remain reviewable")
  expect(result.diff).toContain("-accepted corrected source")
  expect(result.diff).toContain("+original source")
  expect(result.diff).not.toContain("accepted-prerequisite-marker")
  expect(result.diff).not.toContain("published-prerequisite")
  expect(result.diff).not.toContain(PLAN_PATH)
  expect(result.diff).not.toContain("bun.lock")
  expect(await revParse(root, "HEAD")).toBe(before)
  expect(await revParse(root, "plan")).toBe(plan)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("all best bases are combined when recovery has more than two common ancestors", async () => {
  const { root } = await fixture({ thirdBase: true })
  const result = await taskReviewDiff(root, { planBranch: "plan", planPath: PLAN_PATH })
  const expectedBases = 3
  expect(result.bases).toHaveLength(expectedBases)
  expect(result.diff).toContain("task-owned implementation")
  expect(result.diff).not.toContain("third-prerequisite")
  expect(result.diff).not.toContain("accepted-prerequisite-marker")
})

test("conflicting inherited implementation cannot be silently resolved by choosing the smallest diff", async () => {
  const { root } = await fixture({ conflictingSource: true })
  const before = await revParse(root, "HEAD")
  await expect(taskReviewDiff(root, { planBranch: "plan", planPath: PLAN_PATH })).rejects.toThrow(
    "shared.ts",
  )
  expect(await revParse(root, "HEAD")).toBe(before)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("single-base histories retain the normal diff and unsafe record exclusions fail closed", async () => {
  const { root, accepted } = await fixture()
  await gitOk(root, ["config", "color.ui", "always"])
  const result = await taskReviewDiff(root, {
    planBranch: "accepted",
    planPath: PLAN_PATH,
    head: "HEAD",
  })
  expect(result.bases).toEqual([accepted])
  expect(result.diff).toContain("collateral.ts")
  expect(result.diff).not.toContain("\u001b")
  await expect(
    taskReviewDiff(root, { planBranch: "plan", planPath: "docs/plans/../.." }),
  ).rejects.toThrow("safe published plan")
})

test("an unresolvable criss-cross baseline is refused, and restarting the branch preserves its work and yields one unique base", async () => {
  const { root } = await fixture({ conflictingSource: true })
  const prior = await revParse(root, "HEAD")
  await expect(reviewBaseline(root, { planBranch: "plan", planPath: PLAN_PATH })).rejects.toThrow(
    AmbiguousReviewBaseline,
  )
  await write(root, "unsaved.ts", "uncommitted developer work\n")
  const planTip = await revParse(root, "plan")
  const restarted = await restartTaskBranch({
    root,
    worktree: root,
    planTip,
    preservedRef: (oid) => `refs/makina/preserved/test/${oid}`,
    message: "chore: preserve task before restart",
  })
  // The uncommitted work is committed first, so the preserved head is that commit atop the prior one.
  expect(await revParse(root, `${restarted}^`)).toBe(prior)
  expect(await revParse(root, "HEAD")).toBe(planTip)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  expect(await revParse(root, `refs/makina/preserved/test/${restarted}`)).toBe(restarted)
  expect(await gitOk(root, ["show", `${restarted}:unsaved.ts`])).toBe(
    "uncommitted developer work\n",
  )
  const baseline = await reviewBaseline(root, { planBranch: "plan", planPath: PLAN_PATH })
  expect(baseline.bases).toEqual([planTip])
  expect(baseline.base).toBe(planTip)
})

test("a tag sharing the plan branch's short name never replaces the integration side", async () => {
  const { root, accepted } = await fixture()
  const expected = await taskReviewDiff(root, { planBranch: "plan", planPath: PLAN_PATH })
  // An unqualified `plan` now resolves to this tag, whose single base would hide the recovery.
  await gitOk(root, ["tag", "plan", accepted])
  expect(await revParse(root, "plan")).toBe(accepted)
  const actual = await taskReviewDiff(root, { planBranch: "plan", planPath: PLAN_PATH })
  // The virtual base is a fresh commit whose object ID follows the clock, so its identity is its parents.
  expect({ ...actual, base: "" }).toEqual({ ...expected, base: "" })
  const parents = (base: string) => gitOk(root, ["rev-list", "--parents", "-n", "1", base])
  expect((await parents(actual.base)).split(" ").slice(1)).toEqual(
    (await parents(expected.base)).split(" ").slice(1),
  )
  expect(expected.bases).toHaveLength(2)
})

test("a missing plan branch fails closed even when a same-named tag exists", async () => {
  const { root, accepted } = await fixture()
  await gitOk(root, ["tag", "only-a-tag", accepted])
  await expect(
    taskReviewDiff(root, { planBranch: "only-a-tag", planPath: PLAN_PATH }),
  ).rejects.toThrow("refused: no local branch refs/heads/only-a-tag")
})

async function repository(): Promise<string> {
  const root = await repositoryScratch()
  await initTestRepository(root)
  await write(root, "a.ts", "source\n")
  await commitAll(root, "test: initial baseline")
  return root
}

test("a review diff keeps a trailing blank context line of its final hunk", async () => {
  const root = await repository()
  await write(root, "blank.txt", "a\nb\nc\n \n")
  const base = await commitAll(root, "test: trailing blank context")
  await write(root, "blank.txt", "A\nb\nc\n \n")
  const head = await commitAll(root, "test: edit the first line")
  const diff = await diffOmittingLockfiles(root, base, head)
  expect(diff.endsWith("\n  ")).toBe(true)
  expect(diff.endsWith("\n")).toBe(false)
  await gitOk(root, ["checkout", "-q", base])
  await write(root, "review.patch", `${diff}\n`)
  await gitOk(root, ["apply", "--check", "review.patch"])
})

test("a review diff names a path outside ASCII as it is, not in Git's quoted octal form", async () => {
  const root = await repository()
  const base = await revParse(root, "HEAD")
  await write(root, "überblick.md", "eins\n")
  const head = await commitAll(root, "test: a path outside ASCII")
  const diff = await diffOmittingLockfiles(root, base, head)
  expect(diff).toContain("diff --git a/überblick.md b/überblick.md")
  expect(diff).toContain("+++ b/überblick.md")
})

/** Inherited variables that change how Git reads the review diff's exclusion pathspecs. */
const PATHSPEC_OVERRIDES = {
  [GIT_LITERAL_PATHSPECS_KEY]: "1",
  [GIT_NOGLOB_PATHSPECS_KEY]: "1",
} as const

test("inherited pathspec overrides cannot leak the plan record or lockfiles into a review diff", async () => {
  const root = await repository()
  const base = await revParse(root, "HEAD")
  await mkdir(join(root, PLAN_PATH), { recursive: true })
  await mkdir(join(root, "dir"), { recursive: true })
  await write(root, `${PLAN_PATH}/STATUS.md`, "protected record\n")
  await write(root, "bun.lock", "root lock\n")
  await write(root, "dir/bun.lock", "nested lock\n")
  await write(root, "a.ts", "reviewed source\n")
  await commitAll(root, "test: record, lockfiles and source")
  await gitOk(root, ["branch", "reviewed", base])
  const saved = Object.keys(PATHSPEC_OVERRIDES).map(
    (name) => [name, hostEnvironment()[name]] as const,
  )
  Object.assign(hostEnvironment(), PATHSPEC_OVERRIDES)
  try {
    const { diff } = await taskReviewDiff(root, { planBranch: "reviewed", planPath: PLAN_PATH })
    const direct = await diffOmittingLockfiles(root, base, "HEAD", { omittedPaths: [PLAN_PATH] })
    for (const text of [diff, direct]) {
      expect(text).toContain("+reviewed source")
      expect(text).not.toContain(PLAN_PATH)
      expect(text).not.toContain("bun.lock")
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        assignEnv(name, undefined)
      } else {
        assignEnv(name, value)
      }
    }
  }
})

test("a review head with disjoint history fails closed naming the missing common ancestry", async () => {
  const root = await repository()
  await gitOk(root, ["checkout", "-q", "--orphan", "unrelated"])
  await write(root, "a.ts", "unrelated source\n")
  const orphan = await commitAll(root, "test: unrelated orphan history")
  await expect(
    taskReviewDiff(root, { planBranch: "main", planPath: PLAN_PATH, head: orphan }),
  ).rejects.toThrow("Review has no common implementation ancestry")
})
