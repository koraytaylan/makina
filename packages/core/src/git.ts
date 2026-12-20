import { join, posix } from "node:path"
import { refusalOf } from "./errorMessage.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { inLinkedCheckout } from "./gitDirectoryGuard.ts"
import { GIT_ENTRY } from "./gitDirectoryNames.ts"
import {
  commandIndex,
  comparesWorkingTree,
  END_OF_OPTIONS,
  gitlinkPaths,
  type IndexEntry,
  indexEntries,
  markEntries,
  markedPaths,
  SPARSE_RULES_CHECK,
  SPARSE_SETTINGS,
  sparseCheckoutInForce,
  stagedListing,
  stagingAround,
  WHOLE_INDEX_LISTING,
  WHOLE_MARK_LISTING,
} from "./gitHostArguments.ts"
import { journaled } from "./gitJournal.ts"
import {
  exitFailure,
  type GitOptions,
  outputFile,
  type RunResult,
  readOutput,
  runGit,
} from "./gitProcess.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"

/** Abbreviated object id length used when naming commits in logs, reports and refusals. */
const SHORT_OID_LENGTH = 10

/** Abbreviate an object id to {@link SHORT_OID_LENGTH} characters for human-readable evidence. */
const shortOid = (oid: string): string => oid.slice(0, SHORT_OID_LENGTH)

/** Git's literal-pathspec switch: repository paths are never read as glob patterns. */
const LITERAL_PATHSPECS = "--literal-pathspecs"

/**
 * Run `git <args>` in `cwd`; non-zero exits are results, not exceptions. Git runs
 * under the host's own configuration, whatever the command (HOST_CONFIGURATION in
 * gitHostArguments.ts). An `add` is refused before Git starts when it would enter a
 * repository checked out inside `cwd` or, in a linked checkout, pass over a path the index
 * hides ({@link refuseAdd}), and in a linked checkout the answer of a status or a diff is
 * refused when the index hides a path from it ({@link refuseMarkedIndex}).
 * Output is captured in unlinked private files rather than pipes and the call
 * settles on the reaped exit, so a lost pipe end-of-file notification (observed
 * from Bun's child-process layer after Git had exited) can neither hang it nor
 * truncate its output. `options.input` is streamed to standard input, so no
 * scratch file is needed, and a call without input reads a closed one; Git exiting
 * before reading all of it (EPIPE or a silent pipe close) leaves its exit status in charge,
 * but any other input write failure, or input still undelivered, behind a successful
 * exit is, since Git may then have acted on truncated input.
 * @throws {Error} Naming the arguments and `cwd` when Git cannot run or is killed,
 * its output exceeds the buffer, it exceeds `options.timeoutMs`, or a successful
 * exit could not read its input; the original error is kept as `cause` where one exists.
 * A refusal is thrown as it is.
 */
function git(cwd: string, args: string[], options: GitOptions = {}): Promise<RunResult> {
  return journaled({ cwd, args, input: options.input }, async () => {
    await refuseAdd(cwd, args, options)
    const result = await runCapturedGit(cwd, args, options)
    if (
      comparesWorkingTree(args) &&
      (result.code === 0 || (args[commandIndex(args)] === "diff" && result.code === 1))
    ) {
      await refuseMarkedIndex(cwd, options)
    }
    return result
  })
}

/** The marked paths a refusal names before it counts the rest. */
const MAX_NAMED_PATHS = 5

/** The command that clears the mark `option` sets, for the first of `paths`; none for no path. */
function clearing(option: string, paths: readonly string[]): string[] {
  return paths.slice(0, 1).map((path) => `"git update-index --no-${option} -- ${path}"`)
}

/** The exit status of a Git that does not know the command it was given. */
const UNKNOWN_COMMAND_EXIT = 129

/** The registry name of the memory that this Git has no `sparse-checkout check-rules`. */
const SPARSE_CHECK_RULES = "git-sparse-check-rules"

/**
 * The `skipped` paths, read from `cwd`, that the checkout's own sparse patterns include, which Git
 * itself answers (`sparse-checkout check-rules`, Git 2.41 and newer) for paths as the working tree's top
 * names them. Git older than that answers a usage error, which is remembered for the process: nothing
 * is judged there, so a deletion hidden this way goes unseen on it.
 * @throws {Error} Git's own failure to answer.
 */
async function sparseIncluded(cwd: string, skipped: readonly string[]): Promise<string[]> {
  const check = reloadSafeRegistry<{ missing: boolean }>(SPARSE_CHECK_RULES, () => ({
    missing: false,
  }))
  if (check.missing) {
    return []
  }
  const prefix = (await gitOk(cwd, ["rev-parse", "--show-prefix"])).trim()
  const named = new Map(skipped.map((path) => [posix.normalize(posix.join(prefix, path)), path]))
  const input = [...named.keys()].map((path) => `${path}\0`).join("")
  const args = [...SPARSE_RULES_CHECK]
  const answer = await git(cwd, args, { input })
  if (answer.code === UNKNOWN_COMMAND_EXIT) {
    check.missing = true
    return []
  }
  if (answer.code !== 0) {
    throw exitFailure(args, cwd, answer)
  }
  return answer.stdout.split("\0").flatMap((path) => named.get(path) ?? [])
}

/**
 * Refuses a linked checkout whose index marks a path of `entries` so that Git compares it with no file: a
 * changed file behind such a mark is reported by no status and no diff and staged by no `add`, so the
 * host would judge, and commit, a tree the working tree does not hold. A path marked assume-unchanged
 * is always refused. One marked skip-worktree alone is not while a sparse checkout is in force
 * (sparseCheckoutInForce in gitHostArguments.ts): there Git itself clears the mark of every file that
 * is present each time it reads the index, so the mark hides no change of a file, only that a file is
 * absent, which a sparse checkout means. It does hide the deletion of a file the sparse patterns include,
 * which is refused too ({@link sparseIncluded}).
 * @throws {Error} A refusal naming the marked paths and what clears each kind of mark.
 */
async function refuseMarks(cwd: string, entries: readonly IndexEntry[]): Promise<void> {
  const { assumed, skipped } = markedPaths(entries)
  let hiding: string[] = []
  let deleted: string[] = []
  if (skipped.length > 0) {
    const settings = await git(cwd, [...SPARSE_SETTINGS])
    if (sparseCheckoutInForce(settings.stdout)) {
      deleted = await sparseIncluded(cwd, skipped)
    } else {
      hiding = skipped
    }
  }
  const marked = [...assumed, ...hiding]
  if (marked.length > 0) {
    const cleared = [...clearing("assume-unchanged", assumed), ...clearing("skip-worktree", hiding)]
    throw new Error(
      refusalOf(
        `the index of ${cwd} marks ${namedPaths(marked)} as unchanged whatever the working tree holds (assume-unchanged or skip-worktree), so Git reports and stages no change there; makina judges no checkout whose index hides a path: clear each mark, with ${cleared.join(" or ")}, and run again`,
      ),
    )
  }
  if (deleted.length > 0) {
    throw new Error(
      refusalOf(
        `the index of ${cwd} marks ${namedPaths(deleted)} skip-worktree though the sparse checkout's own patterns include them, so Git reports no deletion there; makina judges no checkout whose index hides a path: bring them back with "git sparse-checkout reapply", and run again`,
      ),
    )
  }
}

/** `paths` as a refusal names them: the first {@link MAX_NAMED_PATHS}, and a count of the rest. */
function namedPaths(paths: readonly string[]): string {
  const first = paths.slice(0, MAX_NAMED_PATHS).join(", ")
  if (paths.length > MAX_NAMED_PATHS) {
    return `${first} and ${paths.length - MAX_NAMED_PATHS} more`
  }
  return first
}

/** {@link refuseMarks} for a linked checkout alone: the marks of a person's own working tree are the person's. */
async function refuseMarksInLinkedCheckout(
  cwd: string,
  entries: readonly IndexEntry[],
): Promise<void> {
  if (await inLinkedCheckout(cwd)) {
    await refuseMarks(cwd, entries)
  }
}

/**
 * Refuses the answer of a status or a diff in a linked checkout whose index hides a path ({@link refuseMarks}),
 * from one listing of the whole index made once Git has answered, so a command that could not run fails as
 * itself. A listing that exits with a failure refuses nothing: Git could read no index there, so the
 * comparison trusted none.
 */
async function refuseMarkedIndex(cwd: string, options: GitOptions): Promise<void> {
  if (!(await inLinkedCheckout(cwd))) {
    return
  }
  const { indexFile, timeoutMs, signal } = options
  const listed = await runCapturedGit(cwd, [...WHOLE_MARK_LISTING], {
    indexFile,
    timeoutMs,
    signal,
  })
  if (listed.code === 0) {
    await refuseMarks(cwd, markEntries(listed.stdout))
  }
}

/**
 * The `recorded` paths, read from `cwd`, at which the working tree holds a repository checked out, which
 * its own Git entry shows: a submodule in use, or any repository inside a checkout that was added to its
 * index.
 */
async function checkedOut(cwd: string, recorded: readonly string[]): Promise<string[]> {
  const entries = await Promise.all(
    recorded.map((path) => lstatIfPresent(join(cwd, path, GIT_ENTRY))),
  )
  return recorded.filter((_, index) => entries[index] !== undefined)
}

/**
 * Refuses an `add` over a path a linked checkout's index hides ({@link refuseMarksInLinkedCheckout}), and one over a path at which the
 * index records another repository's commit and the working tree holds that repository checked out: to
 * stage it Git starts a Git process inside it, under that repository's own configuration, and no option
 * keeps Git out. A recorded repository that is not checked out, and one the command's paths leave out,
 * refuse nothing; the host stages a whole working tree with {@link stageAll}, which goes around each.
 * @throws {Error} A refusal naming each such path.
 */
async function refuseAdd(cwd: string, args: string[], { indexFile }: GitOptions): Promise<void> {
  const listing = stagedListing(args)
  if (listing === undefined) {
    return
  }
  const entries = indexEntries(await gitOk(cwd, listing, { indexFile }))
  await refuseMarksInLinkedCheckout(cwd, entries)
  const repositories = await checkedOut(cwd, gitlinkPaths(entries))
  if (repositories.length > 0) {
    throw new Error(
      refusalOf(
        `a Git repository is checked out at ${repositories.join(", ")} inside ${cwd}, and an add over it would run Git inside that repository, under configuration the host does not control; the host stages a whole working tree around such a repository and refuses every other add over one`,
      ),
    )
  }
}

/**
 * Stages every change of the working tree `cwd` is in, as `git add --all` does there, into the
 * checkout's index or the private `indexFile`, without running Git inside a repository checked out in
 * that tree. An `add` over a recorded repository that is checked out starts a `git status` inside it;
 * so the `add` leaves each one out, and its commit is recorded by `update-index`, which reads that
 * repository's HEAD itself and starts nothing. A repository the index does not record yet is staged by
 * the `add`, which starts nothing for one.
 * @throws {Error} A refusal when a linked checkout's index hides a path ({@link refuseMarksInLinkedCheckout}), or when Git fails.
 */
async function stageAll(cwd: string, indexFile?: string): Promise<void> {
  const entries = indexEntries(await gitOk(cwd, [...WHOLE_INDEX_LISTING], { indexFile }))
  await refuseMarksInLinkedCheckout(cwd, entries)
  const around = await checkedOut(cwd, gitlinkPaths(entries))
  const args = stagingAround(around)
  const staged = await journaled({ cwd, args, input: undefined }, () =>
    runCapturedGit(cwd, args, { indexFile }),
  )
  if (staged.code !== 0) {
    throw exitFailure(args, cwd, staged)
  }
  if (around.length > 0) {
    await gitOk(cwd, ["update-index", END_OF_OPTIONS, ...around], { indexFile })
  }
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
    const [out, err] = await Promise.all([
      readOutput(stdout, command, cwd, options.requireUtf8),
      readOutput(stderr, command, cwd),
    ])
    return { code, stdout: out, stderr: err }
  } finally {
    await Promise.allSettled(files.map((file) => file.close()))
  }
}

/**
 * Runs a working-tree `git` command alongside a single `WHOLE_INDEX_LISTING` dump and refuses
 * hidden index marks in linked checkouts without a duplicate `ls-files` spawn.
 */
async function gitStatusWithIndex(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<{ result: RunResult; entries: IndexEntry[] }> {
  let entries: IndexEntry[] = []
  const { indexFile, timeoutMs, signal, requireUtf8 } = options
  const indexOptions: GitOptions = { indexFile, timeoutMs, signal, requireUtf8 }
  const result = await journaled({ cwd, args, input: options.input }, async () => {
    await refuseAdd(cwd, args, options)
    // Parse the index while status is still walking the checkout. A failed
    // status keeps its own diagnostics and never returns a partial listing.
    const [statusResult, listed] = await Promise.all([
      runCapturedGit(cwd, args, options),
      runCapturedGit(cwd, [...WHOLE_INDEX_LISTING], indexOptions).then((listing) => {
        if (listing.code === 0) {
          return indexEntries(listing.stdout)
        }
        return listing
      }),
    ])
    if (statusResult.code === 0) {
      if (!Array.isArray(listed)) {
        throw exitFailure([...WHOLE_INDEX_LISTING], cwd, listed)
      }
      entries = listed
      await refuseMarksInLinkedCheckout(cwd, entries)
    }
    return statusResult
  })
  return { result, entries }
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

export {
  acquireAll,
  git,
  gitOk,
  gitOkWithInput,
  gitStatusWithIndex,
  LITERAL_PATHSPECS,
  SPARSE_CHECK_RULES,
  shortOid,
  stageAll,
}
