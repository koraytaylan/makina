import { posix } from "node:path"
import { git, gitOk } from "./git.ts"
import type { RunResult } from "./gitProcess.ts"
import { unresolvedPaths } from "./gitStatus.ts"

/** Tool-generated lockfile names omitted from model diffs, not from host verification. */
const LOCKFILES: readonly string[] = [
  "Cargo.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]

/** Whether a repository path names a lockfile the review diff omits. */
function isLockfile(path: string): boolean {
  return LOCKFILES.includes(posix.basename(path))
}

/** What a review diff omits and how much context its hunks carry. */
interface DiffOptions {
  /** The paths the diff leaves out, as Git pathspecs of the review's own. */
  omittedPaths?: string[]
  /** The context lines each hunk carries; zero leaves only the changed lines. */
  unified?: number
}

/** Host-collected diff with tool lockfile hunks omitted, naming a path outside ASCII as it is. */
async function diffOmittingLockfiles(
  cwd: string,
  base: string,
  head: string,
  options: DiffOptions = {},
): Promise<string> {
  const { omittedPaths = [], unified = 3 } = options
  const exclusions = LOCKFILES.flatMap((lock) => [`:(exclude)${lock}`, `:(exclude)**/${lock}`])
  const out = await gitOk(cwd, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `--unified=${unified}`,
    `${base}..${head}`,
    "--",
    ".",
    ...exclusions,
    ...omittedPaths.map((path) => `:(exclude,literal)${path}`),
  ])
  // Drop only Git's final newline: trailing blank context lines belong to the last hunk.
  if (out.endsWith("\n")) {
    return out.slice(0, -1)
  }
  return out
}

/** Merge exit diagnostics plus unresolved paths for host-managed conflict resolution. */
interface MergeResult extends RunResult {
  conflicts: string[]
}

/** Merge without fast-forwarding; report conflicts without aborting or resolving the merge. */
async function mergeBranch(cwd: string, branch: string, message?: string): Promise<MergeResult> {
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

export type { MergeResult }
export { diffOmittingLockfiles, isLockfile, mergeBranch }
