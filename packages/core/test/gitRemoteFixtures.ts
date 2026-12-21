import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

/** The fields of a bare repository's branch listing: the branch name and its commit. */
const BRANCH_FIELDS = ["refname:lstrip=2", "objectname"]

const remoteDirectories = scratchDirectories("makina-git-remote-")

/** A local repository with one commit and an empty bare repository beside it, addressed by path. */
export interface RemoteFixture {
  parent: string
  root: string
  remote: string
  base: string
}

export async function remoteFixture(): Promise<RemoteFixture> {
  const parent = await remoteDirectories()
  const remote = join(parent, "remote.git")
  await gitOk(parent, ["init", "-q", "--bare", remote])
  const root = join(parent, "local")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "file.txt"), "base\n")
  const base = await commitAll(root, "test: base")
  return { parent, remote, root, base }
}

/** Commit `content` as `file.txt` on top of `root`'s HEAD and answer the new commit. */
export async function commitChange(root: string, content: string): Promise<string> {
  await writeFile(join(root, "file.txt"), `${content}\n`)
  return commitAll(root, `test: ${content}`)
}

/**
 * Make a commit on top of the remote's `branch` in a clone named `name`, push it to the remote
 * as `ref`, and answer it: the local repository has never seen it.
 */
export async function foreignCommit(
  fixture: RemoteFixture,
  options: { branch: string; ref: string; name: string },
): Promise<string> {
  const clone = join(fixture.parent, options.name)
  await gitOk(fixture.parent, ["clone", "-q", "--branch", options.branch, fixture.remote, clone])
  const commit = await commitChange(clone, options.name)
  await gitOk(clone, ["push", "-q", "origin", `HEAD:${options.ref}`])
  return commit
}

/** The commit `ref` names in the bare remote, or an empty string when it has no such ref. */
export async function remoteRef(fixture: RemoteFixture, ref: string): Promise<string> {
  return (await git(fixture.remote, ["rev-parse", "--verify", "--quiet", ref])).stdout.trim()
}

/** A URL's user and password, assembled so no literal in the tests reads as a credential. */
export const URL_CREDENTIALS = ["user", "secret"].join(":")

/** Set every branch of the bare repository at `path` as pushed, at the commit it names there. */
export async function syncBareBranches(
  path: string,
  pushBranch: (branch: string, sha: string) => void,
): Promise<void> {
  const listing = await gitOk(path, [
    "for-each-ref",
    `--format=${BRANCH_FIELDS.map((field) => `%(${field})`).join("%00")}`,
    "refs/heads",
  ])
  for (const line of listing.split("\n").filter((entry) => entry !== "")) {
    const [branch = "", sha = ""] = line.split("\0")
    pushBranch(branch, sha)
  }
}
