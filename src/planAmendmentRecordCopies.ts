/** Matches the paths a plan amendment changed outside the plan record to the record files they copy, and checks the copies stay in step. */
import { extname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { gitOk } from "./git.ts"
import { diffNameOnly } from "./gitStatus.ts"
import { REGULAR_FILE_MODES, type TreeEntry, treeEntries } from "./gitTree.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { inPathTree } from "./planPaths.ts"
import { mapBounded } from "./sequential.ts"

/** Largest tracked JSON file the host parses when matching it against a plan-record file. */
const MAX_RECORD_COPY_JSON_BYTES = 1_048_576

/** Bounded Git fan-out while matching record copies: a repository may track thousands of files. */
const RECORD_COPY_CONCURRENCY = 8

/** Extension of files compared as JSON values, so a differently formatted copy still matches. */
const JSON_EXTENSION = ".json"

/** Marks a blob that does not parse as JSON. */
const NOT_JSON = Symbol("not JSON")
/**
 * Each tracked copy of a plan-record file, keyed by path, with every record
 * file it copied at the approved revision.
 */
type RecordCopies = Map<string, string[]>
/** The approved tree's regular files, split at the plan record, and a content matcher over them. */
interface RecordCopyTree {
  record: TreeEntry[]
  outside: TreeEntry[]
  sameContent: (left: TreeEntry | undefined, right: TreeEntry | undefined) => Promise<boolean>
}

/** List the approved revision's regular files for record-copy matching. */
async function recordCopyTree(worktree: string, planRelPath: string): Promise<RecordCopyTree> {
  const files = (await treeEntries(worktree, "HEAD", { recursive: true, sizes: true })).filter(
    regularFile,
  )
  return {
    record: files.filter((entry) => inPathTree(entry.path, planRelPath)),
    outside: files.filter((entry) => !inPathTree(entry.path, planRelPath)),
    sameContent: contentMatcher(worktree),
  }
}

/** Whether a tree entry is a regular file blob rather than a symlink, submodule or tree. */
function regularFile(entry: TreeEntry): boolean {
  return entry.type === "blob" && REGULAR_FILE_MODES.has(entry.mode)
}

/**
 * Compare two entries' contents: absent only matches absent, and otherwise
 * they match byte for byte, or as the same JSON value when both are bounded
 * `.json` files; each JSON blob is read and parsed at most once.
 */
function contentMatcher(worktree: string): RecordCopyTree["sameContent"] {
  const values = new Map<string, Promise<unknown>>()
  const value = (oid: string): Promise<unknown> => {
    const known = values.get(oid)
    if (known) {
      return known
    }
    const parsed = gitOk(worktree, ["cat-file", "blob", oid]).then(parsedJson)
    values.set(oid, parsed)
    return parsed
  }
  return async (left, right) => {
    if (left === undefined || right === undefined) {
      return left === right
    }
    if (left.oid === right.oid) {
      return true
    }
    if (!(boundedJson(left) && boundedJson(right))) {
      return false
    }
    const [first, second] = await Promise.all([value(left.oid), value(right.oid)])
    return first !== NOT_JSON && isDeepStrictEqual(first, second)
  }
}

/** Whether an entry is a `.json` file small enough to parse for a semantic comparison. */
function boundedJson(entry: TreeEntry): boolean {
  return (
    extname(entry.path) === JSON_EXTENSION &&
    entry.size !== undefined &&
    entry.size <= MAX_RECORD_COPY_JSON_BYTES
  )
}

/** The JSON value of `text`, or {@link NOT_JSON} when it is not JSON. */
function parsedJson(text: string): unknown {
  const value = parseJsonText(text)
  if (value === undefined) {
    return NOT_JSON
  }
  return value
}

/** Every candidate that copies at least one of `sources`, with all the sources it copies. */
async function recordCopySources(
  candidates: TreeEntry[],
  sources: TreeEntry[],
  sameContent: RecordCopyTree["sameContent"],
): Promise<RecordCopies> {
  const pairs = candidates.flatMap((copy) => sources.map((source) => ({ copy, source })))
  const matches = await mapBounded(pairs, RECORD_COPY_CONCURRENCY, ({ copy, source }) =>
    sameContent(copy, source),
  )
  const copies: RecordCopies = new Map()
  pairs.forEach(({ copy, source }, index) => {
    if (matches[index]) {
      copies.set(copy.path, [...(copies.get(copy.path) ?? []), source.path])
    }
  })
  return copies
}

/**
 * Why the staged amendment leaves a tracked record copy out of step, or nothing
 * when every copy still matches a source it copied: each copy of an amended
 * record file, and each copy the architect changed, must match one of its
 * sources in the staged tree and keep its file mode; a deleted source must
 * take its copies with it.
 */
async function staleRecordCopies(
  worktree: string,
  planRelPath: string,
  changedCopies: RecordCopies,
): Promise<string | undefined> {
  const head = await recordCopyTree(worktree, planRelPath)
  const amendedSources = new Set(
    await diffNameOnly(worktree, ["--cached", "--no-renames", "HEAD", "--", planRelPath]),
  )
  const copies = await recordCopySources(
    head.outside.filter((entry) => !changedCopies.has(entry.path)),
    head.record.filter((entry) => amendedSources.has(entry.path)),
    head.sameContent,
  )
  for (const [path, sources] of changedCopies) {
    copies.set(path, sources)
  }
  if (copies.size === 0) {
    return undefined
  }
  const stagedTree = (await gitOk(worktree, ["write-tree"])).trim()
  const staged = new Map(
    (await treeEntries(worktree, stagedTree, { recursive: true, sizes: true })).map((entry) => [
      entry.path,
      entry,
    ]),
  )
  const approvedModes = new Map(head.outside.map((entry) => [entry.path, entry.mode]))
  const stale = await mapBounded([...copies], RECORD_COPY_CONCURRENCY, async ([path, sources]) => {
    const copy = staged.get(path)
    const matches = await Promise.all(
      sources.map((source) => head.sameContent(copy, staged.get(source))),
    )
    if (matches.some(Boolean) && (copy === undefined || copy.mode === approvedModes.get(path))) {
      return
    }
    return `${path} (a copy of ${sources.join(", ")})`
  })
  const listed = stale.filter((entry) => entry !== undefined)
  if (listed.length === 0) {
    return undefined
  }
  return `the amendment left tracked copies of plan-record files out of step with their sources: ${listed.join("; ")}; every copy must keep its mode and match an amended source byte for byte (or as the same JSON value for .json files), so the amendment was discarded uncommitted`
}

export type { RecordCopies }
export { recordCopySources, recordCopyTree, staleRecordCopies }
