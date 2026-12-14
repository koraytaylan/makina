/** The host judges no linked checkout by what its index hides: a path marked so that Git compares it with no file, or an untracked cache. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import { git, gitOk, gitStatusWithIndex } from "../src/git.ts"
import { inLinkedCheckout } from "../src/gitDirectoryGuard.ts"
import { diffNameOnly, statusClean, uncommittedPaths } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository, scratchDirectories, sh } from "./execution.ts"

const scratch = scratchDirectories("makina-git-index-marks-")

/** A repository with three committed files, one of them in a directory. */
async function repository(): Promise<string> {
  const root = join(await scratch(), "repository")
  await mkdir(join(root, "kept"), { recursive: true })
  await initTestRepository(root)
  await writeFile(join(root, "first.txt"), "one\n")
  await writeFile(join(root, "second.txt"), "one\n")
  await writeFile(join(root, "kept", "third.txt"), "one\n")
  await commitAll(root, "test: base")
  return root
}

/** A linked checkout of a repository, on a branch of its own: what `git worktree add` makes, and the host makes for each role. */
async function linkedCheckout(): Promise<string> {
  const root = await repository()
  const linked = join(await scratch(), "linked")
  await gitOk(root, ["worktree", "add", "-b", "linked", linked])
  return linked
}

/** The refusal of `root` for the marked `paths`, which `option` set and its opposite clears. */
function refusalOf(root: string, paths: string, option: string): string {
  const [first = ""] = paths.split(",")
  return `refused: the index of ${root} marks ${paths} as unchanged whatever the working tree holds (assume-unchanged or skip-worktree), so Git reports and stages no change there; makina judges no checkout whose index hides a path: clear each mark, with "git update-index --no-${option} -- ${first}", and run again`
}

test.each([["assume-unchanged"], ["skip-worktree"]])(
  "a file changed behind --%s is hidden from no status, diff, snapshot or staging: the linked checkout is refused",
  async (option) => {
    const root = await linkedCheckout()
    await gitOk(root, ["update-index", `--${option}`, "--", "first.txt"])
    await writeFile(join(root, "first.txt"), "changed\n")
    const refusal = refusalOf(root, "first.txt", option)
    await expect(statusClean(root)).rejects.toThrow(refusal)
    await expect(uncommittedPaths(root)).rejects.toThrow(refusal)
    await expect(diffNameOnly(root, ["HEAD"])).rejects.toThrow(refusal)
    await expect(checkoutState(root)).rejects.toThrow(refusal)
    await expect(commitAll(root, "host: accept")).rejects.toThrow(refusal)
    await expect(gitOk(root, ["add", "--", "first.txt"])).rejects.toThrow(refusal)
    await gitOk(root, ["update-index", `--no-${option}`, "--", "first.txt"])
    expect(await uncommittedPaths(root)).toEqual(["first.txt"])
  },
)

test.each([["assume-unchanged"], ["skip-worktree"]])(
  "a person's own --%s mark in the main working tree is judged by no status, diff, staging or commit: Git's answer is taken",
  async (option) => {
    const root = await repository()
    await gitOk(root, ["update-index", `--${option}`, "--", "first.txt"])
    await writeFile(join(root, "first.txt"), "changed\n")
    expect(await statusClean(root)).toBe(true)
    expect(await diffNameOnly(root, ["HEAD"])).toEqual([])
    await writeFile(join(root, "second.txt"), "changed\n")
    await gitOk(root, ["add", "--", "second.txt"])
    expect(await uncommittedPaths(root)).toEqual(["second.txt"])
    await commitAll(root, "host: accept")
    expect(await diffNameOnly(root, ["HEAD~1", "HEAD"])).toEqual(["second.txt"])
    expect(await statusClean(root)).toBe(true)
  },
)

test("a main working tree whose Git directory lies elsewhere is no linked checkout: its marks are not judged", async () => {
  const root = await repository()
  const separate = join(await scratch(), "separate.git")
  await rename(join(root, ".git"), separate)
  await writeFile(join(root, ".git"), `gitdir: ${separate}\n`)
  await gitOk(root, ["update-index", "--assume-unchanged", "--", "first.txt"])
  await writeFile(join(root, "first.txt"), "changed\n")
  expect(await statusClean(root)).toBe(true)
})

test("a working tree is a linked checkout when its .git file names a Git directory with a commondir, and in doubt it is judged", async () => {
  const linked = await linkedCheckout()
  expect(await inLinkedCheckout(linked)).toBe(true)
  expect(await inLinkedCheckout(join(linked, "kept"))).toBe(true)
  expect(await inLinkedCheckout(await repository())).toBe(false)
  const doubtful = await scratch()
  expect(await inLinkedCheckout(doubtful)).toBe(true)
  await writeFile(join(doubtful, ".git"), "not a pointer to a Git directory\n")
  expect(await inLinkedCheckout(doubtful)).toBe(true)
  await rm(join(doubtful, ".git"))
  await symlink(join(await repository(), ".git"), join(doubtful, ".git"))
  expect(await inLinkedCheckout(doubtful)).toBe(true)
})

test("a refusal says what clears each kind of mark", async () => {
  const root = await linkedCheckout()
  await gitOk(root, ["update-index", "--skip-worktree", "--", "first.txt"])
  await gitOk(root, ["update-index", "--assume-unchanged", "--", "second.txt"])
  await expect(statusClean(root)).rejects.toThrow(
    'clear each mark, with "git update-index --no-assume-unchanged -- second.txt" or "git update-index --no-skip-worktree -- first.txt", and run again',
  )
})

test("a mark is refused from a directory inside the linked checkout, and an add beside the marked path goes on", async () => {
  const root = await linkedCheckout()
  await gitOk(root, ["update-index", "--assume-unchanged", "--", "first.txt"])
  const inside = join(root, "kept")
  await expect(statusClean(inside)).rejects.toThrow(
    refusalOf(inside, "../first.txt", "assume-unchanged"),
  )
  await writeFile(join(inside, "third.txt"), "changed\n")
  await gitOk(inside, ["add", "--", "third.txt"])
  await gitOk(root, ["update-index", "--no-assume-unchanged", "--", "first.txt"])
  expect(await diffNameOnly(root, ["--cached"])).toEqual(["kept/third.txt"])
})

/** The marked paths a refusal names, and how many more this test marks. */
const NAMED_PATHS = 5
const UNNAMED_PATHS = 2

test("a mark is refused from a directory two levels below the linked checkout's top", async () => {
  const root = await linkedCheckout()
  const deeper = join(root, "kept", "deeper")
  await mkdir(deeper)
  await gitOk(root, ["update-index", "--skip-worktree", "--", "first.txt"])
  await expect(statusClean(deeper)).rejects.toThrow(
    refusalOf(deeper, "../../first.txt", "skip-worktree"),
  )
})

test("a refusal names the first marked paths and counts the rest", async () => {
  const root = await linkedCheckout()
  const names = Array.from(
    { length: NAMED_PATHS + UNNAMED_PATHS },
    (_, index) => `extra-${index}.txt`,
  )
  await Promise.all(names.map((name) => writeFile(join(root, name), "one\n")))
  await commitAll(root, "test: more files")
  await gitOk(root, ["update-index", "--skip-worktree", "--", ...names])
  const named = `${names.slice(0, NAMED_PATHS).join(", ")} and ${UNNAMED_PATHS} more`
  await expect(statusClean(root)).rejects.toThrow(refusalOf(root, named, "skip-worktree"))
})

test("a status that Git could not run fails as itself, not as a look at the index", async () => {
  const outside = await scratch()
  const answer = await git(outside, ["status", "--porcelain"])
  expect(answer.code).not.toBe(0)
  expect(answer.stderr).toContain("not a git repository")
})

test("a sparse checkout is judged: a file it leaves out is no change, and one written back is reported", async () => {
  const root = await linkedCheckout()
  await gitOk(root, ["sparse-checkout", "set", "--no-cone", "/*", "!/second.txt"])
  expect(await statusClean(root)).toBe(true)
  await checkoutState(root)
  await writeFile(join(root, "second.txt"), "changed\n")
  expect(await uncommittedPaths(root)).toEqual(["second.txt"])
  // A mark set by hand on a present file is cleared by Git itself each time it reads the index.
  await gitOk(root, ["update-index", "--skip-worktree", "--", "first.txt"])
  await writeFile(join(root, "first.txt"), "changed\n")
  expect(await uncommittedPaths(root)).toEqual(["first.txt", "second.txt"])
  await commitAll(root, "host: accept")
  // Git stages no path outside a sparse checkout's patterns, so that change stays reported.
  expect(await uncommittedPaths(root)).toEqual(["second.txt"])
})

test("a sparse checkout that expects files outside its patterns keeps the mark on a present file, and is refused", async () => {
  const root = await linkedCheckout()
  await gitOk(root, ["sparse-checkout", "set", "--no-cone", "/*", "!/second.txt"])
  await gitOk(root, ["config", "sparse.expectFilesOutsideOfPatterns", "true"])
  await expect(statusClean(root)).rejects.toThrow(refusalOf(root, "second.txt", "skip-worktree"))
})

test("an assume-unchanged mark is refused in a sparse checkout too", async () => {
  const root = await linkedCheckout()
  await gitOk(root, ["sparse-checkout", "set", "--no-cone", "/*", "!/second.txt"])
  await gitOk(root, ["update-index", "--assume-unchanged", "--", "first.txt"])
  await expect(statusClean(root)).rejects.toThrow(refusalOf(root, "first.txt", "assume-unchanged"))
})

test("an entry added with intent only and an unmerged entry are no marks: Git reports both", async () => {
  const root = await linkedCheckout()
  await writeFile(join(root, "new.txt"), "new\n")
  await gitOk(root, ["add", "--intent-to-add", "--", "new.txt"])
  expect(await uncommittedPaths(root)).toEqual(["new.txt"])
  await rm(join(root, "new.txt"))
  await gitOk(root, ["reset", "-q"])
  await gitOk(root, ["checkout", "-q", "-b", "other"])
  await writeFile(join(root, "first.txt"), "other\n")
  await commitAll(root, "test: other")
  await gitOk(root, ["checkout", "-q", "linked"])
  await writeFile(join(root, "first.txt"), "main\n")
  await commitAll(root, "test: linked")
  expect((await git(root, ["merge", "other"])).code).toBe(1)
  expect(await uncommittedPaths(root)).toEqual(["first.txt"])
})

/** A time long before any index of a test is written, so Git takes a directory stamped with it as settled. */
const SETTLED = new Date("2020-01-01T00:00:00Z")

test("a snapshot and a status read the working tree itself, not an untracked cache the checkout's index holds", async () => {
  const root = await repository()
  const kept = join(root, "kept")
  await writeFile(join(root, ".gitignore"), "*.log\n")
  await commitAll(root, "test: ignore logs")
  // Git then trusts a cached directory by the times a role can set back.
  await gitOk(root, ["config", "core.trustctime", "false"])
  await writeFile(join(kept, "build.log"), "ignored\n")
  await Promise.all([utimes(kept, SETTLED, SETTLED), utimes(root, SETTLED, SETTLED)])
  // As a role's own shell does it: a status that may write the index stores the cache there.
  const cached = await sh(root, "git update-index --untracked-cache && git status --porcelain")
  expect(cached).toEqual({ code: 0, output: "\n" })
  const before = await checkoutState(root)
  expect(before.clean).toBe(true)
  // An ignored file becomes an untracked one: the directory holds as many entries as the cache recorded.
  await rename(join(kept, "build.log"), join(kept, "added.txt"))
  await utimes(kept, SETTLED, SETTLED)
  expect((await sh(root, "git status --porcelain")).output).toBe("\n")
  const after = await checkoutState(root)
  expect(after.clean).toBe(false)
  expect(after.snapshot).not.toBe(before.snapshot)
  expect(await uncommittedPaths(root)).toEqual(["kept/added.txt"])
  // The host's reads left the cache in the index as it was.
  expect((await sh(root, "git status --porcelain")).output).toBe("\n")
})

test("gitStatusWithIndex fails closed when ls-files fails behind a successful status", async () => {
  const root = await repository()
  const processModule = await import("../src/gitProcess.ts")
  const realRunGit = processModule.runGit
  const runGitSpy = spyOn(processModule, "runGit").mockImplementation((launch) => {
    if (launch.args[0] === "ls-files") {
      return Promise.resolve(1)
    }
    return realRunGit(launch)
  })
  try {
    await expect(
      gitStatusWithIndex(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
    ).rejects.toThrow("git ls-files")
  } finally {
    runGitSpy.mockRestore()
  }
})
