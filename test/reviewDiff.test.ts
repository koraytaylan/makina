import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import {
  commitAll,
  diffOmittingLockfiles,
  git,
  gitOk,
  LOCAL_FACTORY_SETTINGS,
  revParse,
  statusClean,
} from "../src/git.ts"
import { taskReviewDiff } from "../src/reviewDiff.ts"

const PLAN_PATH = "docs/plans/0001-review"
const PAYLOAD_LINES = 6000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function write(root: string, path: string, text: string): Promise<void> {
  await writeFile(join(root, path), text)
}

async function mergeInherited(
  root: string,
  branch: string,
  conflictingSource: boolean,
): Promise<void> {
  const result = await git(root, ["merge", "--no-ff", "--no-commit", branch])
  if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr)
  await write(root, `${PLAN_PATH}/STATUS.md`, "approved repaired record\n")
  await write(root, "bun.lock", "approved inherited lock\n")
  if (conflictingSource) await write(root, "shared.ts", "resolved inherited source\n")
  await commitAll(root, "test: recover published changes while preserving first-parent history")
}

async function fixture(options: { thirdBase?: boolean; conflictingSource?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "makina-review-diff-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.name", "test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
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
  if (options.conflictingSource) await write(root, "shared.ts", "different published source\n")
  const published = await commitAll(root, "test: published repair")
  if (options.thirdBase) {
    await gitOk(root, ["checkout", "-qb", "third", origin])
    await write(root, "third-prerequisite.ts", "third prerequisite\n")
    await commitAll(root, "test: independent third common base")
  }
  await gitOk(root, ["checkout", "-qb", "plan", accepted])
  await mergeInherited(root, "published", Boolean(options.conflictingSource))
  if (options.thirdBase) await mergeInherited(root, "third", false)
  await gitOk(root, ["checkout", "-qb", "task", accepted])
  await write(root, "owned.ts", "task-owned implementation\n")
  await write(root, "collateral.ts", "unexpected collateral edit must remain reviewable\n")
  await write(root, "shared.ts", "original source\n")
  await commitAll(root, "test: task changes including a reversion matching another base")
  await mergeInherited(root, "published", Boolean(options.conflictingSource))
  if (options.thirdBase) await mergeInherited(root, "third", false)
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
    planBranch: accepted,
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

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-git-"))
  roots.push(root)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.name", "test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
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

test("only the exact root local settings file is ignored by the cleanliness check", async () => {
  const root = await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await write(root, LOCAL_FACTORY_SETTINGS, "[models]\n")
  expect(await statusClean(root)).toBe(true)
  await write(root, ".makina/other.toml", "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, ".makina/other.toml"))
  await mkdir(join(root, "docs", ".makina"), { recursive: true })
  await write(root, "docs/.makina/factory.toml", "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, "docs"), { recursive: true })
  await mkdir(join(root, "x.makina"), { recursive: true })
  await write(root, "x.makina/factory.toml.bak", "x\n")
  expect(await statusClean(root)).toBe(false)
  await rm(join(root, "x.makina"), { recursive: true })
  expect(await statusClean(root)).toBe(true)
  await gitOk(root, ["mv", "a.ts", "renamed.ts"])
  expect(await statusClean(root)).toBe(false)
  await gitOk(root, ["mv", "renamed.ts", "a.ts"])
  await rm(join(root, LOCAL_FACTORY_SETTINGS))
  await gitOk(root, ["mv", "a.ts", LOCAL_FACTORY_SETTINGS])
  expect(await statusClean(root)).toBe(false)
})

test("inherited repository-locating variables cannot redirect host Git operations", async () => {
  const root = await repository()
  const other = await repository()
  const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE }
  process.env.GIT_DIR = join(other, ".git")
  process.env.GIT_INDEX_FILE = join(other, ".git", "index")
  try {
    expect((await gitOk(root, ["rev-parse", "--absolute-git-dir"])).trim()).toBe(join(root, ".git"))
    await write(root, "b.ts", "new\n")
    await gitOk(root, ["add", "b.ts"])
    expect(await statusClean(other)).toBe(true)
  } finally {
    if (saved.dir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved.dir
    if (saved.index === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = saved.index
  }
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("b.ts\n")
})

test("a Git invocation failure names its arguments and directory", async () => {
  const missing = join(tmpdir(), "makina-git-missing-directory")
  const failure = git(missing, ["status", "--porcelain"])
  await expect(failure).rejects.toThrow(`git status --porcelain failed in ${missing}`)
  await expect(failure).rejects.toHaveProperty("cause")
})

test("a host commit reads its exact message from standard input", async () => {
  const root = await repository()
  await write(root, "b.ts", "new\n")
  const message = "fix(scope): subject — ünïcode\n\nBody line with # hash\n  indented"
  const head = await commitAll(root, message)
  expect(await gitOk(root, ["log", "-1", "--format=%B", head])).toBe(`${message}\n\n`)
  expect(await gitOk(root, ["hash-object", "--stdin"], { input: "new\n" })).toBe(
    await gitOk(root, ["hash-object", "b.ts"]),
  )
})
