/** No Git process the host starts runs a program that Git configuration a role can write names. */
import { expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { checkoutState, contentIdentity } from "../src/checkoutSnapshot.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { git, gitOk, gitStatusWithIndex } from "../src/git.ts"
import { gitlinkPaths, indexEntries, markEntries, markedPaths } from "../src/gitHostArguments.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-git-configuration-")

/** Git's own switch for a clone or a submodule read from a local path, which it refuses by default. */
const LOCAL_CLONES = ["-c", "protocol.file.allow=always"]

/** A repository with one commit, its linked checkout, and a program that records each of its runs. */
async function roleCheckout() {
  const base = await scratch()
  const root = join(base, "repository")
  const checkout = join(base, "checkout")
  const record = join(base, "ran")
  const program = join(base, "program.sh")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  await gitOk(root, ["worktree", "add", "-q", "-b", "task", checkout])
  // It reads nothing and ends at once, so a Git that runs it never waits for it.
  await writeFile(program, `#!/bin/sh\necho "$1" >> '${record}'\nexit 0\n`, {
    mode: EXECUTABLE_MODE,
  })
  const ran = async () =>
    [...new Set((await unlessMissing(readFile(record, "utf8"), "")).split("\n"))].filter(Boolean)
  return { base, root, checkout, program, ran }
}

/**
 * A repository at `directory` with one commit and a change, whose own configuration then names `program` in
 * every way a status or a diff reads.
 */
async function nestedRepository(directory: string, program: string): Promise<void> {
  await mkdir(directory)
  await initTestRepository(directory)
  await writeFile(join(directory, ".gitattributes"), "* filter=marked\n")
  await writeFile(join(directory, "inner.txt"), "one\n")
  await commitAll(directory, "test: nested")
  await gitOk(directory, ["config", "core.fsmonitor", `${program} fsmonitor`])
  await gitOk(directory, ["config", "filter.marked.clean", `${program} clean`])
  await gitOk(directory, ["config", "filter.marked.smudge", `${program} smudge`])
  await gitOk(directory, ["config", "diff.external", `${program} diff`])
  // Same length, so only the clean filter can tell the file changed.
  await writeFile(join(directory, "inner.txt"), "two\n")
}

test("a snapshot of a checkout holding an untracked repository runs no program that repository's configuration names", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await nestedRepository(join(checkout, "vendor"), program)
  await checkoutState(checkout)
  expect(await ran()).toEqual([])
})

test("a status and a snapshot of a checkout whose index holds a repository run no program that repository's configuration names", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await nestedRepository(join(checkout, "vendor"), program)
  await gitOk(checkout, ["add", "vendor"])
  expect(await statusClean(checkout)).toBe(false)
  await checkoutState(checkout)
  expect(await ran()).toEqual([])
})

/** `checkout` with the repository `vendor` checked out in it and recorded in its last commit. */
async function recordedRepository(checkout: string, program: string): Promise<string> {
  const vendor = join(checkout, "vendor")
  await nestedRepository(vendor, program)
  await gitOk(checkout, ["add", "vendor"])
  await gitOk(checkout, ["commit", "-q", "-m", "test: the role commits its repository"])
  return vendor
}

/** Moves the repository at `directory` to a new commit of its own, without a command that reads its working tree. */
async function moveHead(directory: string): Promise<void> {
  const moved = await gitOk(directory, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "moved"])
  await gitOk(directory, ["update-ref", "HEAD", moved.trim()])
}

/** The commit the index of `checkout` records for the repository at `path`. */
async function recordedCommit(checkout: string, path: string): Promise<string> {
  const [entry = ""] = (await gitOk(checkout, ["ls-files", "--stage", "--", path])).split("\t")
  return entry.split(" ")[1] ?? ""
}

test("the host stages and commits a checkout holding a checked-out repository its index records, and runs no program that repository names", async () => {
  const { checkout, program, ran } = await roleCheckout()
  const vendor = await recordedRepository(checkout, program)
  await writeFile(join(checkout, "tracked.txt"), "edited\n")
  await commitAll(checkout, "host: accept")
  expect(await statusClean(checkout)).toBe(true)
  expect(await recordedCommit(checkout, "vendor")).toBe(await revParse(vendor, "HEAD"))
  // The repository moves to a commit of its own: the host records it as Git would.
  await moveHead(vendor)
  expect(await statusClean(checkout)).toBe(false)
  await commitAll(checkout, "host: accept the move")
  expect(await statusClean(checkout)).toBe(true)
  expect(await recordedCommit(checkout, "vendor")).toBe(await revParse(vendor, "HEAD"))
  expect(await ran()).toEqual([])
})

test("the content identity of a changed checkout holding a recorded repository is read without a program that repository names", async () => {
  const { checkout, program, ran } = await roleCheckout()
  const vendor = await recordedRepository(checkout, program)
  const clean = await contentIdentity(checkout, "record")
  await writeFile(join(checkout, "tracked.txt"), "edited\n")
  const edited = await contentIdentity(checkout, "record")
  expect(edited).not.toBe(clean)
  await moveHead(vendor)
  expect(await contentIdentity(checkout, "record")).not.toBe(edited)
  expect(await ran()).toEqual([])
})

test("a host commit that stages for itself, or finds nothing to commit, stays out of a checked-out repository", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await recordedRepository(checkout, program)
  await writeFile(join(checkout, "tracked.txt"), "edited\n")
  expect((await git(checkout, ["commit", "-q", "-a", "-m", "host: all"])).code).toBe(0)
  const only = ["commit", "-q", "--only", "-m", "host: one", "--", "vendor"]
  expect((await git(checkout, only)).code).toBe(1)
  const include = ["commit", "-q", "--include", "-m", "host: with", "--", "vendor"]
  expect((await git(checkout, include)).code).toBe(1)
  expect((await git(checkout, ["commit", "-q", "-m", "host: nothing"])).code).toBe(1)
  expect(await ran()).toEqual([])
})

test("an add over a checked-out repository the index records is refused before Git enters it", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await recordedRepository(checkout, program)
  const refusal = `refused: a Git repository is checked out at vendor inside ${checkout}, and an add over it would run Git inside that repository`
  await expect(gitOk(checkout, ["add", "--", "vendor"])).rejects.toThrow(refusal)
  await expect(gitOk(checkout, ["add", "-A"])).rejects.toThrow(refusal)
  await expect(gitOk(checkout, ["add", "--update", "--", "."])).rejects.toThrow(refusal)
  expect(await ran()).toEqual([])
})

test("staging a whole working tree from a directory inside it is refused for a repository checked out elsewhere in the tree", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await nestedRepository(join(checkout, "vendor"), program)
  await gitOk(checkout, ["add", "vendor"])
  const inside = join(checkout, "deep")
  await mkdir(inside)
  await expect(gitOk(inside, ["add", "-A"])).rejects.toThrow(
    `refused: a Git repository is checked out at ../vendor inside ${inside}`,
  )
  expect(await ran()).toEqual([])
})

test("staging beside a checked-out repository the pathspec leaves out goes on", async () => {
  const { checkout, program, ran } = await roleCheckout()
  await nestedRepository(join(checkout, "vendor"), program)
  await gitOk(checkout, ["add", "vendor"])
  await writeFile(join(checkout, "tracked.txt"), "edited\n")
  await gitOk(checkout, ["add", "--", "tracked.txt"])
  expect(await gitOk(checkout, ["diff", "--cached", "--name-only"])).toContain("tracked.txt")
  expect(await ran()).toEqual([])
})

test("Git is not started in a working tree whose .git directory holds a commondir, which only a linked checkout's Git directory holds", async () => {
  const { root, checkout } = await roleCheckout()
  const redirect = join(root, ".git", "commondir")
  // A commondir naming the directory itself leaves Git reading the same repository.
  await writeFile(redirect, ".\n")
  const refusal = `refused: ${redirect} names another directory as the one whose configuration Git reads in ${root}, and Git writes no such file into a working tree's .git directory; makina starts no Git there: remove ${redirect} and run again`
  await expect(gitOk(root, ["rev-parse", "HEAD"])).rejects.toThrow(refusal)
  await mkdir(join(root, "deep"))
  await expect(statusClean(join(root, "deep"))).rejects.toThrow(refusal)
  expect(await statusClean(checkout)).toBe(true)
  await rm(redirect)
  expect(await statusClean(root)).toBe(true)
})

test("a file monitor the checkout's own worktree configuration names is not run", async () => {
  const { root, checkout, program, ran } = await roleCheckout()
  await gitOk(root, ["config", "extensions.worktreeConfig", "true"])
  await gitOk(checkout, ["config", "--worktree", "core.fsmonitor", `${program} fsmonitor`])
  expect(await statusClean(checkout)).toBe(true)
  await checkoutState(checkout)
  expect(await ran()).toEqual([])
})

/** `checkout` with a submodule checked out at an older commit of its two, whose own configuration names `program`. */
async function checkedOutSubmodule(base: string, checkout: string, program: string) {
  const library = join(base, "library")
  await mkdir(library)
  await initTestRepository(library)
  await writeFile(join(library, "lib.txt"), "one\n")
  await commitAll(library, "test: library")
  await gitOk(checkout, [...LOCAL_CLONES, "submodule", "add", "-q", library, "sub"])
  await gitOk(checkout, ["commit", "-q", "-m", "test: add the submodule"])
  await writeFile(join(checkout, "sub", "lib.txt"), "two\n")
  await commitAll(join(checkout, "sub"), "test: library again")
  await commitAll(checkout, "test: move the submodule")
  const submodule = join(checkout, "sub")
  await gitOk(submodule, ["config", "filter.marked.smudge", `${program} smudge`])
  await gitOk(submodule, ["config", "diff.external", `${program} diff`])
  const attributes = (await gitOk(submodule, ["rev-parse", "--git-path", "info/attributes"])).trim()
  await mkdir(dirname(resolve(submodule, attributes)), { recursive: true })
  await writeFile(resolve(submodule, attributes), "* filter=marked\n")
}

test("the person's submodule.recurse does not send a host checkout into a submodule", async () => {
  const { base, root, checkout, program, ran } = await roleCheckout()
  await checkedOutSubmodule(base, checkout, program)
  await gitOk(root, ["config", "submodule.recurse", "true"])
  await gitOk(checkout, ["checkout", "--force", "--detach", "HEAD~1"])
  await gitOk(checkout, ["reset", "--hard", "task"])
  expect(await ran()).toEqual([])
})

test("the person's diff.submodule does not send a host diff into a submodule", async () => {
  const { base, root, checkout, program, ran } = await roleCheckout()
  await checkedOutSubmodule(base, checkout, program)
  await gitOk(root, ["config", "diff.submodule", "diff"])
  await gitOk(checkout, ["show", "HEAD"])
  await gitOk(checkout, ["diff", "HEAD~1", "HEAD"])
  expect(await ran()).toEqual([])
})

test("markEntries parses light ls-files -v -z output for assume-unchanged and skip-worktree paths", () => {
  const parsed = markEntries("H tracked.ts\0h hidden.ts\0S sparse.ts\0")
  expect(markedPaths(parsed)).toEqual({
    assumed: ["hidden.ts"],
    skipped: ["sparse.ts"],
  })
})

test("the staged index listing preserves tags, modes and paths with tabs across conflict stages", () => {
  const entries = indexEntries(
    "h 100755 af01 0\t leading space\0M 100644 ab02 2\tfile\tname\n\0M 160000 cd03 3\tfile\tname\n\0",
  )
  expect(entries).toEqual([
    { tag: "h", mode: "100755", path: " leading space" },
    { tag: "M", mode: "100644", path: "file\tname\n" },
    { tag: "M", mode: "160000", path: "file\tname\n" },
  ])
  expect(markedPaths(entries)).toEqual({ assumed: [" leading space"], skipped: [] })
  expect(gitlinkPaths(entries)).toEqual(["file\tname\n"])
})

test("a failed status keeps its diagnostics and returns no entries even when the index is readable", async () => {
  const { root } = await roleCheckout()
  const { entries, result } = await gitStatusWithIndex(root, ["status", "--unknown-option"])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("unknown-option")
  expect(entries).toEqual([])
  expect(await statusClean(root)).toBe(true)
})
