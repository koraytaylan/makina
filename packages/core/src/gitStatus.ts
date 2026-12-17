import { gitOk } from "./git.ts"

// With rename folding disabled a tracked path has just one NUL-terminated record.
// Capture the worktree mode and everything after the last fixed field, including whitespace.
const ORDINARY_CHANGE = /^1 (?:[^ ]+ ){4}(?<mode>[^ ]+) (?:[^ ]+ ){2}(?<path>.+)$/su
const UNMERGED_CHANGE = /^u (?:[^ ]+ ){5}(?<mode>[^ ]+) (?:[^ ]+ ){3}(?<path>.+)$/su
const MISSING_MODE = "000000"

const NON_TRACKED_RECORD = /^[#?!] /u

/**
 * Dirty tracked paths in a NUL-split porcelain v2 summary with --no-renames.
 * Keep deletions separate: an indexed path Git reports missing may now be a special file.
 * @throws When Git reports a change whose worktree path cannot be determined.
 */
function trackedWorktreePaths(records: readonly string[]) {
  const paths: string[] = []
  const missing: string[] = []
  for (const record of records) {
    if (!NON_TRACKED_RECORD.test(record)) {
      const fields = (ORDINARY_CHANGE.exec(record) ?? UNMERGED_CHANGE.exec(record))?.groups
      if (!fields?.path) {
        throw new Error("unrecognized Git status record while fingerprinting the checkout")
      }
      if (fields.mode === MISSING_MODE) {
        missing.push(fields.path)
      } else {
        paths.push(fields.path)
      }
    }
  }
  return { paths, missing }
}

const STATUS_PATH_OFFSET = 3

/** Width of the `XY` status code on a porcelain v1 status record. */
const STATUS_CODE_LENGTH = 2

/** Width of the `XY ` prefix on a porcelain v1 status record. */
const STATUS_PREFIX_LENGTH = 3

/** Porcelain v1 status codes whose `-z` record carries a second (source) path. */
const RENAME_OR_COPY_PATTERN = /[RC]/u

/** Porcelain v1 status code of an untracked path. */
const UNTRACKED_CODE = "??"

/** One `git status --porcelain=v1 -z` record: its `XY` code and the paths it carries. */
interface PorcelainEntry {
  code: string
  paths: string[]
}

/**
 * Parse `git status --porcelain=v1 -z` into each record's code and paths, verbatim:
 * a rename or copy record lists its destination and then its source path.
 */
function porcelainEntries(output: string): PorcelainEntry[] {
  // Every record and source path is NUL-terminated, so the final field is empty.
  const fields = output.split("\0").slice(0, -1)
  const entries: PorcelainEntry[] = []
  let index = 0
  while (index < fields.length) {
    const field = fields[index] ?? ""
    const code = field.slice(0, STATUS_CODE_LENGTH)
    const paths = [field.slice(STATUS_PREFIX_LENGTH)]
    index += 1
    if (RENAME_OR_COPY_PATTERN.test(code)) {
      paths.push(fields[index] ?? "")
      index += 1
    }
    entries.push({ code, paths })
  }
  return entries
}

/** The destination path of every record in a `git status --porcelain=v1 -z` listing, in listing order. */
function porcelainPaths(output: string): string[] {
  return porcelainEntries(output).flatMap(({ paths }) => paths.slice(0, 1))
}

/** Repository-relative directory holding Makina's local settings and runtime state. */
const MAKINA_DIR = ".makina"

/** Repository-relative path of the gitignored, machine-local factory settings file. */
const LOCAL_FACTORY_SETTINGS = `${MAKINA_DIR}/factory.toml`

/**
 * Repository-relative directory of host-owned run state (locks, checkpoints,
 * activity, stop markers), as Git pathspecs and ignore rules spell it.
 */
const FACTORY_STATE_PATH = `${MAKINA_DIR}/factory`

/**
 * Whether a status record is host-local state rather than a change: the exact
 * root `.makina/factory.toml` settings file, or an untracked file under the
 * root host run-state directory. The host commits ignore rules for both on its
 * first run, after which Git hides them in every checkout; exempting them here
 * keeps a plan's own run lock, taken before admission, from dirtying a
 * repository that has not run Makina yet. Tracked run-state changes, renames
 * and look-alike or nested paths still count as changes.
 */
function hostLocalState({ code, paths }: PorcelainEntry): boolean {
  if (paths.every((path) => path === LOCAL_FACTORY_SETTINGS)) {
    return true
  }
  return (
    code === UNTRACKED_CODE &&
    paths.length === 1 &&
    (paths[0] ?? "").startsWith(`${FACTORY_STATE_PATH}/`)
  )
}

/**
 * Require no staged, unstaged, or untracked changes; host-local settings and
 * untracked host run state never dirty the tree (see {@link hostLocalState}).
 * Untracked files are listed individually, so an unignored settings file is not
 * hidden behind a collapsed `.makina/` directory entry. A submodule checked out
 * at another commit than the recorded one is a change; uncommitted content inside
 * a checked-out submodule is not counted, here or by any other status this module
 * reads, since Git would run inside that repository to find it
 * (WITHOUT_SUBMODULE_CONTENT in gitHostArguments.ts). A checkout snapshot reads
 * that content as plain files (checkoutSnapshot.ts).
 * @throws {Error} A refusal when the index hides a path from Git's status, as it does
 * for every status and diff the host reads (refuseMarks in git.ts).
 */
async function statusClean(cwd: string): Promise<boolean> {
  return (await dirtyPaths(cwd)).length === 0
}

/**
 * The destination path of every change {@link statusClean} counts, in listing
 * order: host-local settings and untracked host run state are left out.
 */
async function dirtyPaths(cwd: string): Promise<string[]> {
  const out = await gitOk(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  return porcelainEntries(out)
    .filter((entry) => !hostLocalState(entry))
    .flatMap(({ paths }) => paths.slice(0, 1))
}

/**
 * Every path with an uncommitted change in the checkout, untracked files included,
 * read NUL-delimited so no path is quoted, split or renamed by Git's porcelain output.
 */
async function uncommittedPaths(cwd: string): Promise<string[]> {
  const status = await gitOk(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
  ])
  return status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(STATUS_PATH_OFFSET))
}

/** Whether the index holds any change under `path` relative to `HEAD`. */
async function hasStagedChanges(cwd: string, path: string): Promise<boolean> {
  return (await gitOk(cwd, ["diff", "--cached", "--name-only", "--", path])).trim() !== ""
}

/** Read unmerged paths using NUL delimiters so unusual filenames remain intact. */
function unresolvedPaths(cwd: string): Promise<string[]> {
  return diffNameOnly(cwd, ["--diff-filter=U"])
}

/**
 * Paths a `git diff --name-only` invocation with the extra `args` names, read
 * NUL-delimited and untrimmed so quoted, whitespace-bearing or newline-bearing
 * filenames stay literal rather than in Git's display form.
 */
async function diffNameOnly(cwd: string, args: readonly string[]): Promise<string[]> {
  return (await gitOk(cwd, ["diff", "--name-only", "-z", ...args])).split("\0").filter(Boolean)
}

/**
 * List a checkout's changed paths as porcelain v1 status lines (untracked files
 * included, renames split into deletion and addition), sorted by UTF-16 code
 * units so the listing, and any failure fingerprint built from it, is
 * locale-independent.
 */
async function changedPathListing(worktree: string): Promise<string[]> {
  const status = await gitOk(worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--no-renames",
  ])
  // Default ordering compares UTF-16 code units, so the listing is locale-independent.
  return status.split("\n").filter(Boolean).toSorted()
}

export {
  changedPathListing,
  diffNameOnly,
  dirtyPaths,
  FACTORY_STATE_PATH,
  hasStagedChanges,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  porcelainPaths,
  statusClean,
  trackedWorktreePaths,
  uncommittedPaths,
  unresolvedPaths,
}
