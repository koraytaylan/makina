import { git, gitOk, gitOkWithInput, WITHOUT_HOOKS } from "./git.ts"
import { exitFailure } from "./gitProcess.ts"
import { OBJECT_ID_PATTERN, revParse } from "./gitRepository.ts"

/** Tree entry modes of a tracked regular file, executable or not. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"])

/** One `git ls-tree` entry; `size` is the blob's byte size when listed with sizes. */
interface TreeEntry {
  mode: string
  type: string
  oid: string
  path: string
  size?: number
}

/** Separator of an `ls-tree` entry's metadata fields; `-l` pads the size column. */
const TREE_ENTRY_FIELD_SEPARATOR = / +/u

/**
 * List `tree`'s entries under `paths` (all when empty), NUL-delimited so every
 * path stays literal; `recursive` descends into subtrees and `sizes` adds each
 * blob's byte size.
 * @throws {Error} When Git fails or prints an entry that is not `mode type oid[ size]<TAB>path`.
 */
async function treeEntries(
  cwd: string,
  tree: string,
  options: { recursive?: boolean; sizes?: boolean; paths?: readonly string[] } = {},
): Promise<TreeEntry[]> {
  const args = ["ls-tree", "-z"]
  if (options.recursive) {
    args.push("-r")
  }
  if (options.sizes) {
    args.push("-l")
  }
  const listing = await gitOk(cwd, [...args, tree, "--", ...(options.paths ?? [])])
  return listing
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("\t")
      const [mode, type, oid, size] = entry.slice(0, separator).split(TREE_ENTRY_FIELD_SEPARATOR)
      const sized = options.sizes === true && type === "blob"
      const bytes = Number(size)
      if (separator < 0 || !mode || !type || !oid || (sized && !Number.isSafeInteger(bytes))) {
        throw new Error(`unreadable tree entry in ${tree}: ${entry}`)
      }
      const listed: TreeEntry = { mode, type, oid, path: entry.slice(separator + 1) }
      if (sized) {
        listed.size = bytes
      }
      return listed
    })
}

/**
 * Create a commit object for `tree` without touching any ref, index or working tree.
 * @param parents Parent commits in order; the first is the first parent.
 * @returns The new commit's object ID.
 */
async function commitTree(
  cwd: string,
  tree: string,
  parents: readonly string[],
  message: string,
): Promise<string> {
  const parentArgs = parents.flatMap((parent) => ["-p", parent])
  return (await gitOk(cwd, ["commit-tree", tree, ...parentArgs, "-m", message])).trim()
}

/**
 * Stage all changes and commit with the message read from standard input, so no
 * scratch file can be left behind; return the new HEAD OID. With `withoutHooks`
 * every repository hook is disabled, for host commits whose tree must be exactly
 * the tree the host already proved (a task review snapshot after its gates, a
 * plan's completion records after acceptance): a pre-commit, prepare-commit-msg
 * or commit-msg hook could otherwise rewrite that content after validation.
 */
async function commitAll(
  cwd: string,
  message: string,
  options: { withoutHooks?: boolean } = {},
): Promise<string> {
  await gitOk(cwd, ["add", "-A"])
  let hookOptions: readonly string[] = []
  if (options.withoutHooks) {
    hookOptions = WITHOUT_HOOKS
  }
  let commitMessage = `${message}\n`
  if (message.endsWith("\n")) {
    commitMessage = message
  }
  await gitOk(cwd, [...hookOptions, "commit", "-F", "-"], {
    input: commitMessage,
  })
  return revParse(cwd, "HEAD")
}

/**
 * Exit status of `git merge-base` when the revisions share no common ancestor (with
 * no output); every other non-zero exit is a genuine failure.
 */
const NO_MERGE_BASE_EXIT_CODE = 1

/** Exit status of `git merge-tree --write-tree` when the merge completes with conflicts. */
const MERGE_TREE_CONFLICT_EXIT_CODE = 1

/**
 * Merge `left` and `right` into a tree without moving any ref, index or checkout,
 * parsing NUL-separated output so conflicted paths stay verbatim.
 * @throws {Error} Git's diagnostics unless the merge completed with a valid tree ID.
 */
async function mergeTree(
  cwd: string,
  left: string,
  right: string,
): Promise<{ code: number; tree: string; conflicts: string[] }> {
  const args = ["merge-tree", "--write-tree", "--name-only", "-z", left, right]
  const result = await git(cwd, args)
  const [tree = "", ...fields] = result.stdout.split("\0")
  // Git also exits with the conflict status for an unresolvable revision, printing no tree.
  const merged = result.code === 0 || result.code === MERGE_TREE_CONFLICT_EXIT_CODE
  if (!(merged && OBJECT_ID_PATTERN.test(tree))) {
    throw exitFailure(args, cwd, result)
  }
  const end = fields.indexOf("")
  let choice: string[]
  if (end === -1) {
    choice = fields
  } else {
    choice = fields.slice(0, end)
  }
  return { code: result.code, tree, conflicts: choice }
}

/** Write `text` to the object database as a blob and return its object ID. */
function writeBlob(cwd: string, text: string): Promise<string> {
  return gitOkWithInput(cwd, ["hash-object", "-w", "--stdin"], text)
}

/**
 * The content of `path` at `rev`, or `undefined` when that tree has no such
 * entry. Absence is read from `ls-tree` listing nothing, never from a failing
 * `show`, so a bad revision, corrupt object or timeout still throws.
 * @throws {Error} When either Git command fails.
 */
async function showIfPresent(cwd: string, rev: string, path: string): Promise<string | undefined> {
  if (!(await gitOk(cwd, ["ls-tree", rev, "--", path])).trim()) {
    return undefined
  }
  return gitOk(cwd, ["show", `${rev}:${path}`])
}

export type { TreeEntry }
export {
  commitAll,
  commitTree,
  mergeTree,
  NO_MERGE_BASE_EXIT_CODE,
  REGULAR_FILE_MODES,
  showIfPresent,
  treeEntries,
  writeBlob,
}
