/** The lines a task changed since its rejected review snapshot, and whether a finding cites them. */
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { changesSinceRejection } from "./reviewDiff.ts"
import type { Finding } from "./types.ts"
import { type DiffHunk, diffFiles, diffFileText } from "./unifiedDiff.ts"

/** The new-side line ranges the task's changes since the rejected snapshot touch, by file path. */
type ChangedLines = Map<string, [number, number][]>

const FILE_LOCATION = /^(?<path>.+?)(?::(?<line>\d+))?$/u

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
  for (const file of diffFiles(diff)) {
    const { path } = file
    if (path !== undefined && file.hunks.length > 0) {
      lines.set(path, [...(lines.get(path) ?? []), ...file.hunks.map(hunkRange)])
    }
  }
  return lines
}

/**
 * The new-side lines a hunk covers. A deleted file has none, so all of its old lines count as changed; a pure
 * deletion inside a file covers the line it removed from and the one after it.
 */
function hunkRange({ newStart, newCount }: DiffHunk): [number, number] {
  if (newCount === 0 && newStart === 0) {
    return [0, Number.MAX_SAFE_INTEGER]
  }
  if (newCount === 0) {
    return [newStart, newStart + 1]
  }
  return [newStart, newStart + newCount - 1]
}

/** A finding's location: the path it names and the first line it cites, when it cites one. */
function findingSite(finding: Finding): { path: string; line?: number } | undefined {
  const site = FILE_LOCATION.exec((finding.file ?? "").trim())?.groups
  if (site?.path === undefined || site.path === "") {
    return undefined
  }
  if (site.line === undefined) {
    return { path: site.path }
  }
  return { path: site.path, line: Number(site.line) }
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

/** Whether `range` holds any of `lines` of the file at `path`. */
function rangeHolds(range: ScopeSite, path: string, [start, end]: [number, number]): boolean {
  return sameFile(path, range.file) && range.start <= end && start <= range.end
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
  return [...changed].some(([path, hunks]) => hunks.some((lines) => rangeHolds(range, path, lines)))
}

/** The scopes, by index, whose ranges hold lines of `hunk`; every scope when none does, or the hunk's file is unnamed. */
function hunkScopes(
  scopes: readonly { ranges: ScopeSite[] }[],
  path: string | undefined,
  hunk: DiffHunk,
): number[] {
  const all = scopes.map((_scope, index) => index)
  if (path === undefined) {
    return all
  }
  const lines = hunkRange(hunk)
  const holders = all.filter((index) =>
    (scopes[index]?.ranges ?? []).some((range) => rangeHolds(range, path, lines)),
  )
  if (holders.length === 0) {
    return all
  }
  return holders
}

/**
 * The part of `diff` each scope's reviewer is shown, in the scopes' order: the hunks that touch the scope's ranges,
 * under their file's header. A hunk that touches no scope, and a file with no hunks, is in every part, so the parts
 * together hold all of the diff and no change goes unread.
 */
function changesByScope(diff: string, scopes: readonly { ranges: ScopeSite[] }[]): string[] {
  const files = diffFiles(diff)
  return scopes.map((_scope, index) =>
    files
      .flatMap((file) => {
        const shown = file.hunks.filter((hunk) =>
          hunkScopes(scopes, file.path, hunk).includes(index),
        )
        if (shown.length === 0 && file.hunks.length > 0) {
          return []
        }
        return [diffFileText(file, shown)]
      })
      .join("\n"),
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
  changesByScope,
  type LaterChanges,
  laterChanges,
  touchedScopes,
}
