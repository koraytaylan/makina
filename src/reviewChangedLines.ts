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

/**
 * The lines the task changed since its rejected snapshot, or undefined for a first round or when
 * the changes cannot be measured (then every finding stands).
 */
async function laterChangedLines(
  context: TaskRunContext,
  review: { head: string; base: string },
): Promise<ChangedLines | undefined> {
  const rejectedHead = context.tstate.reviewRejectedHead
  if (rejectedHead === undefined) {
    return undefined
  }
  try {
    const changes = await changesSinceRejection(context.worktree, {
      base: review.base,
      rejectedHead,
      head: review.head,
      planPath: context.deps.plan.relPath,
    })
    if (changes === undefined) {
      return undefined
    }
    return changedLinesOf(changes)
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

/** Whether a finding's cited location lies in the task's changes; a location that cannot be read does. */
function atChangedCode(finding: Finding, changed: ChangedLines): boolean {
  const site = findingSite(finding)
  if (site === undefined) {
    return true
  }
  const paths = [...changed.keys()].filter(
    (path) => path === site.path || path.endsWith(`/${site.path}`),
  )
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

export { atChangedCode, type ChangedLines, changedLinesOf, laterChangedLines }
