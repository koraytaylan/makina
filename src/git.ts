import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const MAX_GIT_BUFFER_BYTES = 67_108_864
/** Repository-relative path of the gitignored, machine-local factory settings file. */
export const LOCAL_FACTORY_SETTINGS = ".makina/factory.toml"
/** A full Git object ID in either the SHA-1 (40 hex) or SHA-256 (64 hex) object format. */
export const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/** Captured process exit and output; invocation failures are rejected separately. */
export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Run `git <args>` in `cwd`; non-zero exits are results, not exceptions. */
export function git(cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: MAX_GIT_BUFFER_BYTES }, (error, stdout, stderr) => {
      if (error && typeof (error as { code?: number }).code !== "number") {
        reject(error)
      } else {
        resolve({
          code: (error as { code?: number } | null)?.code ?? 0,
          stdout: String(stdout),
          stderr: String(stderr),
        })
      }
    })
  })
}

/** Run Git and return stdout, throwing with captured diagnostics on a non-zero exit. */
export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args)
  if (result.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}: ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  return result.stdout
}

/** Resolve a Git reference to its trimmed revision output, refusing unresolved references. */
export const revParse = (cwd: string, ref: string) =>
  gitOk(cwd, ["rev-parse", ref]).then((out) => out.trim())

/** Read the checked-out branch name; detached HEAD yields an empty string. */
export const currentBranch = (cwd: string) =>
  gitOk(cwd, ["branch", "--show-current"]).then((out) => out.trim())

/** True when `cwd` sits inside a git repository. */
export async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--is-inside-work-tree"])
  return result.code === 0 && result.stdout.trim() === "true"
}

/** Resolve an invoking directory to its checkout root, refusing non-repositories. */
export async function repositoryRoot(cwd: string): Promise<string> {
  if (!(await isGitRepo(cwd))) throw new Error(`refused: ${cwd} is not a git repository`)
  return (await gitOk(cwd, ["rev-parse", "--show-toplevel"])).trim()
}

/** Require no staged, unstaged, or untracked changes; local factory settings never dirty the tree. */
export async function statusClean(cwd: string): Promise<boolean> {
  const out = await gitOk(cwd, ["status", "--porcelain"])
  return (
    out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.includes(LOCAL_FACTORY_SETTINGS)).length === 0
  )
}

/** Test a local branch reference, not a remote-tracking branch or tag. */
export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
  return result.code === 0
}

/** Resolve the common ancestor of two revisions, throwing when Git cannot find one. */
export const mergeBase = (cwd: string, a: string, b: string) =>
  gitOk(cwd, ["merge-base", a, b]).then((out) => out.trim())

/** Tool-generated lockfile names omitted from model diffs, not from host verification. */
export const LOCKFILES: readonly string[] = [
  "Cargo.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]

/** Host-collected diff with tool lockfile hunks omitted. */
export async function diffOmittingLockfiles(
  cwd: string,
  base: string,
  head: string,
  omittedPaths: string[] = [],
): Promise<string> {
  const exclusions = LOCKFILES.flatMap((lock) => [`:(exclude)${lock}`, `:(exclude)**/${lock}`])
  const out = await gitOk(cwd, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `${base}..${head}`,
    "--",
    ".",
    ...exclusions,
    ...omittedPaths.map((path) => `:(exclude,literal)${path}`),
  ])
  return out.trim()
}

/** Merge exit diagnostics plus unresolved paths for host-managed conflict resolution. */
export interface MergeResult extends RunResult {
  conflicts: string[]
}

/** Merge without fast-forwarding; report conflicts without aborting or resolving the merge. */
export async function mergeBranch(
  cwd: string,
  branch: string,
  message?: string,
): Promise<MergeResult> {
  const args = ["merge", "--no-ff", branch]
  if (message) {
    args.push("-m", message)
  }
  const result = await git(cwd, args)
  if (result.code === 0) {
    return { ...result, conflicts: [] }
  }
  const conflicts = await unresolvedPaths(cwd)
  return { ...result, conflicts }
}

/** Stage all changes and commit using a temporary message file; return the new HEAD OID. */
export async function commitAll(cwd: string, message: string): Promise<string> {
  await gitOk(cwd, ["add", "-A"])
  const dir = await mkdtemp(join(tmpdir(), "makina-commit-"))
  const file = join(dir, "message.txt")
  try {
    await writeFile(file, message.endsWith("\n") ? message : `${message}\n`)
    await gitOk(cwd, ["commit", "-F", file])
    return await revParse(cwd, "HEAD")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Read unmerged paths using NUL delimiters so unusual filenames remain intact. */
export async function unresolvedPaths(cwd: string): Promise<string[]> {
  const output = await gitOk(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])
  return output.split("\0").filter(Boolean)
}
