import { execFile } from "node:child_process"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitConflictLinePattern } from "./patterns.ts"

const MAX_GIT_BUFFER_BYTES = 67_108_864
const GIT_STATUS_PREFIX_LENGTH = 3

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Run `git <args>` in `cwd`; non-zero exits are results, not exceptions. */
export function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: MAX_GIT_BUFFER_BYTES },
      (error, stdout, stderr) => {
        if (error && typeof (error as { code?: number }).code !== "number") {
          reject(error)
        } else {
          resolve({
            code: (error as { code?: number } | null)?.code ?? 0,
            stdout: String(stdout),
            stderr: String(stderr),
          })
        }
      },
    )
  })
}

export async function gitOk(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const result = await git(cwd, args, timeoutMs)
  if (result.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}: ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  return result.stdout
}

export const revParse = (cwd: string, ref: string) =>
  gitOk(cwd, ["rev-parse", ref]).then((out) => out.trim())

export const currentBranch = (cwd: string) =>
  gitOk(cwd, ["branch", "--show-current"]).then((out) => out.trim())

/** True when `cwd` sits inside a git repository. */
export async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--is-inside-work-tree"])
  return result.code === 0 && result.stdout.trim() === "true"
}

export async function statusClean(cwd: string): Promise<boolean> {
  const out = await gitOk(cwd, ["status", "--porcelain"])
  return out.trim() === ""
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
  return result.code === 0
}

export const mergeBase = (cwd: string, a: string, b: string) =>
  gitOk(cwd, ["merge-base", a, b]).then((out) => out.trim())

const LOCKFILES = [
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
): Promise<string> {
  const exclusions = LOCKFILES.flatMap((lock) => [`:(exclude)${lock}`, `:(exclude)**/${lock}`])
  const out = await gitOk(cwd, ["diff", `${base}..${head}`, "--", ".", ...exclusions])
  return out.trim()
}

export interface MergeResult extends RunResult {
  conflicts: string[]
}

/** Merge `branch` into the current branch of `cwd`. */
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
  const status = await git(cwd, ["status", "--porcelain"]).catch(() => ({
    code: 1,
    stdout: "",
    stderr: "",
  }))
  const conflicts = status.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => gitConflictLinePattern.test(line))
    .map((line) => line.slice(GIT_STATUS_PREFIX_LENGTH))
  return { ...result, conflicts }
}

/** Commit all changes in `cwd` with a message file (hermetic, no shell quoting). */
export async function commitAll(cwd: string, message: string): Promise<string> {
  await gitOk(cwd, ["add", "-A"])
  const dir = await mkdtemp(join(tmpdir(), "makina-commit-"))
  const file = join(dir, "message.txt")
  await writeFile(file, message.endsWith("\n") ? message : `${message}\n`)
  await gitOk(cwd, ["commit", "-F", file])
  const { rm } = await import("node:fs/promises")
  await rm(dir, { recursive: true, force: true })
  return revParse(cwd, "HEAD")
}

export async function unresolvedPaths(cwd: string): Promise<string[]> {
  const result = await git(cwd, ["status", "--porcelain"])
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => gitConflictLinePattern.test(line))
    .map((line) => line.slice(GIT_STATUS_PREFIX_LENGTH))
}
