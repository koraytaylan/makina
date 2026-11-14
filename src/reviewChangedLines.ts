/** The lines a task changed since its rejected review snapshot, and whether a finding cites them. */
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { changesSinceRejection } from "./reviewDiff.ts"
import type { Finding } from "./types.ts"

/** The new-side line ranges the task's changes since the rejected snapshot touch, by file path. */
type ChangedLines = Map<string, [number, number][]>

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/
const REMOVED_FILE = /^--- (?:a\/)?(.*)$/
const ADDED_FILE = /^\+\+\+ (?:b\/)?(.*)$/
const FILE_LOCATION = /^(.+?)(?::(\d+))?$/
const NO_FILE = "/dev/null"

/** The task's changes since its rejected snapshot: the diff and the new-side lines it touches. */
interface LaterChanges {
  diff: string
  lines: ChangedLines
}

/**
 * The task's changes since its rejected snapshot, or undefined for a first round or when the
 * changes cannot be measured (then the whole change is judged, as before).
 */
async function laterChanges(
  context: TaskRunContext,
  review: { head: string; base: string },
): Promise<LaterChanges | undefined> {
  const rejectedHead = context.tstate.reviewRejectedHead
  if (rejectedHead === undefined) {
    return undefined
  }
  try {
    const diff = await changesSinceRejection(context.worktree, {
      base: review.base,
      rejectedHead,
      head: review.head,
      planPath: context.deps.plan.relPath,
    })
    if (diff === undefined) {
      return undefined
    }
    return { diff, lines: changedLinesOf(diff) }
  } catch (error) {
    context.deps.log(
      `task ${context.task.id}: the changes since ${rejectedHead} could not be measured: ${errorMessage(error)}`,
    )
    return undefined
  }
}

/** The new-side line ranges of a unified diff's hunks, grouped by the file they change. */
function changedLinesOf(diff: string): ChangedLines {
  const lines: ChangedLines = new Map()
  let removedPath: string | undefined
  let addedPath: string | undefined
  for (const line of diff.split("\n")) {
    const removed = REMOVED_FILE.exec(line)
    const added = ADDED_FILE.exec(line)
    const range = hunkRange(line)
    const path = changedPath(addedPath, removedPath)
    if (removed !== null) {
      ;[, removedPath] = removed
      addedPath = undefined
    } else if (added !== null) {
      ;[, addedPath] = added
    } else if (range !== undefined && path !== undefined) {
      const ranges = lines.get(path) ?? []
      ranges.push(range)
      lines.set(path, ranges)
    }
  }
  return lines
}

/** The file a hunk changes: its new name, or its old name for a deleted file. */
function changedPath(added: string | undefined, removed: string | undefined): string | undefined {
  if (added !== undefined && added !== NO_FILE) {
    return added
  }
  if (removed !== undefined && removed !== NO_FILE) {
    return removed
  }
  return undefined
}

/**
 * The new-side lines a hunk header covers. A deleted file has none, so all of its old lines count as
 * changed; a pure deletion inside a file covers the line it removed from and the one after it.
 */
function hunkRange(line: string): [number, number] | undefined {
  const hunk = HUNK_HEADER.exec(line)
  if (hunk === null) {
    return undefined
  }
  const start = Number(hunk[1])
  const count = Number(hunk[2] ?? 1)
  if (count === 0 && start === 0) {
    return [0, Number.MAX_SAFE_INTEGER]
  }
  if (count === 0) {
    return [start, start + 1]
  }
  return [start, start + count - 1]
}

/** A finding's location: the path it names and the first line it cites, when it cites one. */
function findingSite(finding: Finding): { path: string; line?: number } | undefined {
  const match = FILE_LOCATION.exec((finding.file ?? "").trim())
  if (match === null || match[1] === undefined || match[1] === "") {
    return undefined
  }
  if (match[2] === undefined) {
    return { path: match[1] }
  }
  return { path: match[1], line: Number(match[2]) }
}

/** Whether two paths name one file: equal, or one is the tail of the other. */
function sameFile(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

/** A scope range: the file it covers and its lines. */
interface ScopeSite {
  file: string
  start: number
  end: number
}

/**
 * The scopes a later round judges: those holding a changed line, or a site an open ledger class
 * cites. A scope neither changed nor cited was judged in an earlier round and is not judged again.
 */
function touchedScopes<T extends { ranges: ScopeSite[] }>(
  scopes: readonly T[],
  changed: ChangedLines,
  ledger: readonly Finding[],
): T[] {
  return scopes.filter((scope) =>
    scope.ranges.some((range) => rangeTouched(range, changed, ledger)),
  )
}

function rangeTouched(
  range: ScopeSite,
  changed: ChangedLines,
  ledger: readonly Finding[],
): boolean {
  const cited = ledger.some((entry) => {
    const site = findingSite(entry)
    return site !== undefined && sameFile(range.file, site.path)
  })
  if (cited) {
    return true
  }
  return [...changed.keys()]
    .filter((path) => sameFile(path, range.file))
    .some((path) =>
      (changed.get(path) ?? []).some(([start, end]) => range.start <= end && start <= range.end),
    )
}

/** Whether a finding's cited location lies in the task's changes; a location that cannot be read does. */
function atChangedCode(finding: Finding, changed: ChangedLines): boolean {
  const site = findingSite(finding)
  if (site === undefined) {
    return true
  }
  const paths = [...changed.keys()].filter((path) => sameFile(path, site.path))
  if (paths.length === 0) {
    return false
  }
  const { line } = site
  if (line === undefined) {
    return true
  }
  return paths.some((path) =>
    (changed.get(path) ?? []).some(([start, end]) => line >= start && line <= end),
  )
}

export {
  atChangedCode,
  type ChangedLines,
  changedLinesOf,
  type LaterChanges,
  laterChanges,
  touchedScopes,
}
