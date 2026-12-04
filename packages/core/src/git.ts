import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import {
  exitFailure,
  type GitOptions,
  outputFile,
  type RunResult,
  readOutput,
  runGit,
} from "./gitProcess.ts"
import { journalEvent } from "./journal.ts"

/** Abbreviated object id length used when naming commits in logs, reports and refusals. */
const SHORT_OID_LENGTH = 10

/** Abbreviate an object id to {@link SHORT_OID_LENGTH} characters for human-readable evidence. */
const shortOid = (oid: string): string => oid.slice(0, SHORT_OID_LENGTH)

/**
 * Disables every repository hook for one host-owned Git command: a pre-commit,
 * prepare-commit-msg or commit-msg hook could otherwise rewrite reviewed content
 * or the approval subject after the host validated them, and a post-checkout hook
 * on a host worktree registration could run repository-controlled code in or
 * write byproducts into the new checkout.
 */
const WITHOUT_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const

/** Git's literal-pathspec switch: repository paths are never read as glob patterns. */
const LITERAL_PATHSPECS = "--literal-pathspecs"

/**
 * Run `git <args>` in `cwd`; non-zero exits are results, not exceptions.
 * Output is captured in unlinked private files rather than pipes and the call
 * settles on the reaped exit, so a lost pipe end-of-file notification (observed
 * from Bun's child-process layer after Git had exited) can neither hang it nor
 * truncate its output. `options.input` is streamed to standard input, so no
 * scratch file is needed; Git exiting before reading all of it (EPIPE) is not an
 * error, because its exit status decides, but any other input write failure, or
 * input still undelivered, behind a successful exit is, since Git may then have
 * acted on truncated input.
 * @throws {Error} Naming the arguments and `cwd` when Git cannot run or is killed,
 * its output exceeds the buffer, it exceeds `options.timeoutMs`, or a successful
 * exit could not read its input; the original error is kept as `cause` where one exists.
 */
async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<RunResult> {
  const started = Date.now()
  const { input } = options
  try {
    const result = await runCapturedGit(cwd, args, options)
    journalGit({ cwd, args, input, ms: Date.now() - started }, result)
    return result
  } catch (error) {
    journalGit({ cwd, args, input, ms: Date.now() - started }, { error: errorMessage(error) })
    throw error
  }
}

/** Longest part of one Git stream, and of its input, a journal keeps. */
const MAX_JOURNALED_GIT_CHARACTERS = 65_536

/** Records one Git invocation and what it answered. */
function journalGit(
  invocation: { cwd: string; args: string[]; input: string | undefined; ms: number },
  answer: RunResult | { error: string },
): void {
  const bounded = (text: string): string => excerpt(text, MAX_JOURNALED_GIT_CHARACTERS)
  const { input, ...rest } = invocation
  let outcome: Readonly<Record<string, unknown>> = { ...answer }
  if ("stdout" in answer) {
    outcome = { code: answer.code, stdout: bounded(answer.stdout), stderr: bounded(answer.stderr) }
  }
  journalEvent("git", {
    ...rest,
    ...(input !== undefined && { input: bounded(input) }),
    ...outcome,
  })
}

/** Run Git with its output captured in unlinked files and settle on its reaped exit. */
async function runCapturedGit(
  cwd: string,
  args: string[],
  options: GitOptions,
): Promise<RunResult> {
  const command = `git ${args.join(" ")}`
  const files = await acquireAll([outputFile(), outputFile()], (file) => file.close())
  try {
    const [stdout, stderr] = files
    const code = await runGit({ cwd, args, command, options, stdout: stdout.fd, stderr: stderr.fd })
    const [out, err] = await Promise.all(files.map((file) => readOutput(file, command, cwd)))
    return { code, stdout: out, stderr: err }
  } finally {
    await Promise.allSettled(files.map((file) => file.close()))
  }
}

/** Run Git and return stdout, throwing with captured diagnostics on a non-zero exit. */
async function gitOk(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await git(cwd, args, options)
  if (result.code !== 0) {
    throw exitFailure(args, cwd, result)
  }
  return result.stdout
}

/**
 * Run Git with `input` on stdin and return trimmed stdout, bounded by `timeoutMs`
 * so object and tree writes stay finite; input handling and inherited Git override
 * stripping are exactly those of {@link git}.
 * @throws {Error} On a non-zero exit, timeout, unread input, oversized output or spawn failure.
 */
async function gitOkWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = INPUT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  return (await gitOk(cwd, args, { input, timeoutMs })).trim()
}

/** Default bound for a stdin-fed Git object or tree write. */
const INPUT_REQUEST_TIMEOUT_MS = 10_000

/**
 * Await every concurrent acquisition; when any rejects, release each one that
 * succeeded (tolerating release failures) and rethrow the first rejection in input
 * order, so a partial acquisition never leaks a resource until garbage collection.
 * @throws {unknown} The first rejected acquisition's reason, after releasing the rest.
 */
async function acquireAll<T>(
  acquisitions: readonly Promise<T>[],
  release: (value: T) => Promise<unknown>,
): Promise<T[]> {
  const settled = await Promise.allSettled(acquisitions)
  const failure = settled.find((result) => result.status === "rejected")
  if (failure === undefined) {
    return settled.map((result) => (result as PromiseFulfilledResult<T>).value)
  }
  await Promise.allSettled(
    settled.flatMap((result) => {
      if (result.status === "fulfilled") {
        return [release(result.value)]
      }
      return []
    }),
  )
  throw failure.reason
}

export { acquireAll, git, gitOk, gitOkWithInput, LITERAL_PATHSPECS, shortOid, WITHOUT_HOOKS }
