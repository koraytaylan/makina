/**
 * The words the host adds to every Git process it starts, and what it reads from a command's own words
 * and from a listing of the index around it. Pure text: gitProcess.ts spawns under {@link hostArguments},
 * and git.ts lists the index, refuses on what {@link markedPaths} and {@link gitlinkPaths} find, and
 * stages a whole working tree with {@link stagingAround}.
 */

/**
 * The configuration every host Git process is started with. A command-line value outranks every
 * configuration file, and Git hands it on to each Git process it starts, so no file undoes one of
 * these. A role's checkout, that checkout's own Git directory and any repository inside the checkout
 * are the role's to write, and a program one of them names would be run by a host command as the
 * host, outside the role's sandbox.
 *
 * - No repository hook runs: a relative `core.hooksPath` names a file inside whichever checkout Git
 *   runs in. A hook that configuration defines ignores `core.hooksPath`; gitProcess.ts switches each one
 *   off by name (gitConfiguredHooks.ts).
 * - No file monitor runs: `core.fsmonitor` names a program that every read of a working tree starts.
 * - No command enters a submodule because `submodule.recurse` asks it to, and no diff starts one
 *   inside a submodule because `diff.submodule` asks for its content: Git would run there under the
 *   submodule's own configuration.
 * - No `commit` looks for uncommitted content inside a submodule (`diff.ignoreSubmodules`), for which
 *   it starts a `git status` there: neither one that stages for itself (`--all`, or paths) nor one
 *   that finds nothing to commit and prints a status.
 *
 * These close only what they name. A filter, a diff or merge driver, a signing program, a credential
 * helper and a transport command run from whatever configuration Git reads. So the files that decide
 * which configuration a checkout reads are kept from its role (gitConfigurationFiles in
 * roleConfinementScope.ts), a comparison of a working tree stays out of every repository checked out
 * inside it ({@link WITHOUT_SUBMODULE_CONTENT}), and an `add` stays out of one too: the host stages a
 * whole working tree around it ({@link stagingAround}), and any other `add` over one is refused
 * before Git starts ({@link stagedListing}).
 *
 * Not closed: a `commit` that finds nothing to commit still enters a submodule whose entry in the
 * checkout's `.gitmodules` sets `ignore` to `none` or `untracked`, which outranks the word above; a
 * repository checked out between the look at the index and the `add` it allows is entered; and so is
 * one that another command enters, such as an `rm` of a submodule without `--force`.
 */
const HOST_CONFIGURATION = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "diff.submodule=short",
  "-c",
  "diff.ignoresubmodules=dirty",
] as const

/** Git's own options that take their value as the next word. */
const VALUED_GIT_OPTIONS: ReadonlySet<string> = new Set(["-c", "-C"])

/** The index in `args` of the Git command, past the options Git itself takes before it. */
function commandIndex(args: readonly string[], from = 0): number {
  const word = args[from]
  if (word === undefined || !word.startsWith("-")) {
    return from
  }
  if (VALUED_GIT_OPTIONS.has(word)) {
    return commandIndex(args, from + 2)
  }
  return commandIndex(args, from + 1)
}

/** The commands that compare a working tree with the index or a commit. */
const WORKING_TREE_COMPARISONS: ReadonlySet<string> = new Set(["status", "diff"])

/**
 * Keeps a comparison out of every repository checked out at a submodule's path: to learn whether
 * such a repository holds uncommitted content, Git starts a Git process inside it, under its own
 * configuration. A submodule checked out at another commit than the recorded one is still
 * reported, which Git reads without a process; its uncommitted content is not, so a snapshot reads
 * that content as plain files (checkoutSnapshot.ts). Only the option on the command line does it:
 * a configured default yields to each submodule's own `ignore` setting, which the checkout holds.
 */
const WITHOUT_SUBMODULE_CONTENT = "--ignore-submodules=dirty"

/** Boolean `git diff` flags accepted safely without affecting positional argument counting. */
const DIFF_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--cached",
  "--staged",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--binary",
  "--quiet",
  "--name-only",
  "--name-status",
  "--numstat",
  "--stat",
  "--shortstat",
  "--summary",
  "--raw",
  "--patch",
  "-p",
  "-u",
  "--full-index",
  "-z",
  "--exit-code",
  "--check",
  "-M",
  "--find-renames",
  "-B",
  "--no-renames",
])

/** Flag carrying an inline `--key=value` setting that consumes no following word. */
const INLINE_FLAG = /^--[^=]+=.+$/u

/** Classifies one `git diff` argument before `--` without assuming working-tree independence on unknown flags. */
function classifyDiffArg(word: string): "invalid" | "cached" | "ok" | "positional" {
  if (word === "--no-index") {
    return "invalid"
  }
  if (word === "--cached" || word === "--staged") {
    return "cached"
  }
  if (word.startsWith("-") && word !== "-") {
    if (DIFF_BOOLEAN_FLAGS.has(word) || INLINE_FLAG.test(word)) {
      return "ok"
    }
    return "invalid"
  }
  return "positional"
}

interface DiffArgSummary {
  readonly invalid: boolean
  readonly cached: boolean
  readonly positionalCount: number
  readonly firstPositional: string
  readonly hasRange: boolean
}

function summarizeDiffArgs(beforeDash: readonly string[]): DiffArgSummary {
  let cached = false
  let positionalCount = 0
  let firstPositional = ""
  let hasRange = false
  for (const word of beforeDash) {
    const kind = classifyDiffArg(word)
    if (kind === "invalid") {
      return {
        invalid: true,
        cached: false,
        positionalCount: 0,
        firstPositional: "",
        hasRange: false,
      }
    }
    if (kind === "cached") {
      cached = true
    } else if (kind === "positional") {
      positionalCount += 1
      firstPositional ||= word
      hasRange ||= word.includes("..")
    }
  }
  return { invalid: false, cached, positionalCount, firstPositional, hasRange }
}

/** Whether a `git diff` invocation compares only commits or index entries rather than the working tree. */
function isNonWorkingTreeDiff(diffArgs: readonly string[]): boolean {
  const doubleDash = diffArgs.indexOf("--")
  let beforeDash = diffArgs
  if (doubleDash >= 0) {
    beforeDash = diffArgs.slice(0, doubleDash)
  }
  const summary = summarizeDiffArgs(beforeDash)
  if (summary.invalid) {
    return false
  }
  return (
    summary.cached ||
    (summary.positionalCount >= 2 && (doubleDash >= 0 || summary.hasRange)) ||
    (summary.positionalCount === 1 && summary.firstPositional.includes(".."))
  )
}

/** Whether `args` are a comparison of a working tree with the index or a commit. */
function comparesWorkingTree(args: readonly string[]): boolean {
  const index = commandIndex(args)
  const command = args[index]
  if (command === undefined || !WORKING_TREE_COMPARISONS.has(command)) {
    return false
  }
  if (command === "diff" && isNonWorkingTreeDiff(args.slice(index + 1))) {
    return false
  }
  return true
}

/**
 * Keeps a comparison from the untracked cache an index may hold: a list of each directory's untracked
 * files that a status trusts for as long as the directory's recorded times and size still match. The
 * index is the role's to write, and under `core.trustctime=false` a role sets those times back, so a
 * status would report the list as it was and not the file added since. Only a comparison gets the
 * word: it never writes the index (the host's Git takes no optional lock), whereas a command that
 * writes one under this word would drop the person's cache from it.
 */
const WITHOUT_UNTRACKED_CACHE = ["-c", "core.untrackedCache=false"] as const

/**
 * `args` as the host runs them: under {@link HOST_CONFIGURATION}, and a comparison of a working tree
 * under {@link WITHOUT_UNTRACKED_CACHE} and with {@link WITHOUT_SUBMODULE_CONTENT}.
 */
function hostArguments(args: readonly string[]): string[] {
  if (!comparesWorkingTree(args)) {
    return [...HOST_CONFIGURATION, ...args]
  }
  const at = commandIndex(args)
  return [
    ...HOST_CONFIGURATION,
    ...WITHOUT_UNTRACKED_CACHE,
    ...args.slice(0, at + 1),
    WITHOUT_SUBMODULE_CONTENT,
    ...args.slice(at + 1),
  ]
}

/** The word that ends a command's options: every word after it is a path. */
const END_OF_OPTIONS = "--"

/**
 * The Git arguments that list every index entry under the directory Git runs in, each behind the tag
 * of its marks, for {@link indexEntries}.
 */
const INDEX_LISTING = ["ls-files", "--stage", "-v", "-z"] as const

/** The path that names a whole working tree from any directory inside it. */
const WHOLE_WORKING_TREE = ":/"

/**
 * The Git arguments that list the index entries an `add` would stage over, or undefined when `args`
 * are no `add`. To stage a path at which the index records another repository's commit and the
 * working tree holds that repository checked out, an `add` starts a `git status` inside it, under
 * that repository's own configuration, and no option or configuration keeps it out. The listing
 * reads paths as `args` do, under the same options before the command; an `add` that names no path
 * stages the whole working tree, wherever in it Git runs, and is listed as {@link WHOLE_WORKING_TREE}.
 */
function stagedListing(args: readonly string[]): string[] | undefined {
  const at = commandIndex(args)
  if (args[at] !== "add") {
    return undefined
  }
  const words = args.slice(at + 1)
  let end = words.indexOf(END_OF_OPTIONS)
  if (end === -1) {
    end = words.length
  }
  let listed = [
    ...words.slice(0, end).filter((word) => !word.startsWith("-")),
    ...words.slice(end + 1),
  ]
  if (listed.length === 0) {
    listed = [WHOLE_WORKING_TREE]
  }
  return [...args.slice(0, at), ...INDEX_LISTING, END_OF_OPTIONS, ...listed]
}

/** The Git arguments that list every index entry of the working tree Git runs in, from any directory inside it. */
const WHOLE_INDEX_LISTING = [...INDEX_LISTING, END_OF_OPTIONS, WHOLE_WORKING_TREE] as const

/** Lighter tag-only index listing (`-v -z`, without `--stage`) for {@link markEntries} when modes are unneeded. */
const WHOLE_MARK_LISTING = ["ls-files", "-v", "-z", END_OF_OPTIONS, WHOLE_WORKING_TREE] as const

/**
 * The Git arguments that stage every change of the working tree Git runs in, as `git add --all` does,
 * except at the paths `around`, which are named as a {@link WHOLE_INDEX_LISTING} names them. Git reads
 * each of them as that exact path, never as a pattern.
 */
function stagingAround(around: readonly string[]): string[] {
  return [
    "add",
    "--all",
    END_OF_OPTIONS,
    WHOLE_WORKING_TREE,
    ...around.map((path) => `:(exclude,literal)${path}`),
  ]
}

/** One entry of an {@link INDEX_LISTING}: the tag of its marks, its mode and its path. */
interface IndexEntry {
  tag: string
  mode: string
  path: string
}

/** The entries a {@link WHOLE_MARK_LISTING} printed (`<tag> <path>\0`). */
function markEntries(listing: string): IndexEntry[] {
  return listing
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({
      tag: entry.slice(0, 1),
      mode: "",
      path: entry.slice(2),
    }))
}

/** Read `<tag> <mode> <oid> <stage>\t<path>\0` without splitting the unused object ids and stages. */
function indexEntries(listing: string): IndexEntry[] {
  const entries: IndexEntry[] = []
  for (const entry of listing.split("\0")) {
    if (entry) {
      entries.push({
        tag: entry.slice(0, 1),
        mode: entry.slice(2, entry.indexOf(" ", 2)),
        path: entry.slice(entry.indexOf("\t") + 1),
      })
    }
  }
  return entries
}

/** The mode of an index entry that records another repository's commit: a submodule, or any repository added as one. */
const GITLINK_MODE = "160000"

/** The paths, each once, of the `entries` that record another repository's commit. */
function gitlinkPaths(entries: readonly IndexEntry[]): string[] {
  return [
    ...new Set(entries.filter((entry) => entry.mode === GITLINK_MODE).map((entry) => entry.path)),
  ]
}

/** The tags of an entry Git compares with its file: one that is cached, and one that is unmerged. */
const COMPARED_TAGS: ReadonlySet<string> = new Set(["H", "M"])

/** The tag of an entry marked skip-worktree and nothing else. */
const SKIPPED_TAG = "S"

/**
 * The paths of the `entries` Git compares with no file, whatever the working tree holds: those marked
 * assume-unchanged (`update-index --assume-unchanged`, a lower-case tag) as `assumed`, and those marked
 * skip-worktree alone (`update-index --skip-worktree`, or a sparse checkout) as `skipped`. A status, a
 * diff and an `add` report no change of such a path, so a changed file behind one goes unseen. A tag
 * this does not know counts as `assumed`.
 */
function markedPaths(entries: readonly IndexEntry[]): { assumed: string[]; skipped: string[] } {
  const marked = entries.filter((entry) => !COMPARED_TAGS.has(entry.tag))
  const paths = (kept: (entry: IndexEntry) => boolean): string[] => [
    ...new Set(marked.filter(kept).map((entry) => entry.path)),
  ]
  return {
    assumed: paths((entry) => entry.tag !== SKIPPED_TAG),
    skipped: paths((entry) => entry.tag === SKIPPED_TAG),
  }
}

/**
 * The Git arguments that print the two settings under which Git itself clears a skip-worktree mark
 * whose file is present each time it reads the index, as `true` or `false`, the last line of a
 * setting being its value.
 */
const SPARSE_SETTINGS = [
  "config",
  "--type=bool",
  "--get-regexp",
  "^(core\\.sparsecheckout|sparse\\.expectfilesoutsideofpatterns)$",
] as const

/**
 * The Git arguments that answer which of the NUL-separated paths on standard input, named as the
 * working tree's top names them, the checkout's own sparse patterns include, in cone mode and not.
 */
const SPARSE_RULES_CHECK = ["sparse-checkout", "check-rules", "-z"] as const

/**
 * Whether the {@link SPARSE_SETTINGS} that `settings` prints put a sparse checkout in force in which
 * a skip-worktree mark hides no present file: `core.sparseCheckout` is on, and
 * `sparse.expectFilesOutsideOfPatterns`, which keeps the mark on a present file, is not.
 */
function sparseCheckoutInForce(settings: string): boolean {
  const values = new Map(
    settings
      .split("\n")
      .filter(Boolean)
      .map((line): [string, string] => {
        const [name = "", value = ""] = line.split(" ")
        return [name, value]
      }),
  )
  return (
    values.get("core.sparsecheckout") === "true" &&
    values.get("sparse.expectfilesoutsideofpatterns") !== "true"
  )
}

export type { IndexEntry }
export {
  COMPARED_TAGS,
  commandIndex,
  comparesWorkingTree,
  END_OF_OPTIONS,
  gitlinkPaths,
  HOST_CONFIGURATION,
  hostArguments,
  INDEX_LISTING,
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
}
