/** The lines a task changed since its rejected review snapshot, and whether a finding cites them. */
import type { LedgerFinding } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { changesSinceRejection } from "./reviewDiff.ts"
import { classReports } from "./taskReviewScopes.ts"
import type { Finding } from "./types.ts"
import { type DiffHunk, diffFiles, diffFileText, wholeFileChanges } from "./unifiedDiff.ts"
import { findingLines, findingPath } from "./verdict.ts"

/** The new-side line ranges the task's changes since the rejected snapshot touch, by file path. */
type ChangedLines = Map<string, [number, number][]>

/** The key of the changes whose file's name the diff does not give readably; no file has an empty name. */
const UNNAMED_FILE = ""

/** The range of a file changed as a whole: every line it has or had. */
const WHOLE_FILE: [number, number] = [0, Number.MAX_SAFE_INTEGER]

/** Changes a Git header can record alongside textual hunks. */
const FILE_METADATA = /^(?:old mode|rename from|copy from) /u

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

/**
 * The new-side line ranges of a unified diff's hunks, grouped by the file they change. A file the diff changes
 * without a hunk (its mode, its name, binary content, or an empty file added or removed) is changed code all the
 * same, at every line, and so is the name a rename took a file from. Changes whose file's name cannot be read are
 * kept under {@link UNNAMED_FILE}, since any finding may be about them.
 */
function changedLinesOf(diff: string): ChangedLines {
  const lines: ChangedLines = new Map()
  const add = (path: string | undefined, ranges: [number, number][]) => {
    const key = path ?? UNNAMED_FILE
    lines.set(key, [...(lines.get(key) ?? []), ...ranges])
  }
  for (const file of diffFiles(diff)) {
    if (file.hunks.length > 0) {
      add(file.path, file.hunks.map(hunkRange))
    }
    for (const path of wholeFileChanges(file)) {
      add(path, [WHOLE_FILE])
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
    return WHOLE_FILE
  }
  if (newCount === 0) {
    return [newStart, newStart + 1]
  }
  return [newStart, newStart + newCount - 1]
}

/** A finding's location: the file it names and the lines it cites, when it cites any. */
function findingSite(finding: Finding): { path: string; lines?: [number, number] } | undefined {
  const path = findingPath(finding)
  if (path === "") {
    return undefined
  }
  const lines = findingLines(finding)
  if (lines === undefined) {
    return { path }
  }
  return { path, lines }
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
  ledger: readonly LedgerFinding[],
): T[] {
  const reports = ledger.flatMap(classReports)
  return scopes.filter((scope) =>
    scope.ranges.some((range) => rangeTouched(range, changed, reports)),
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

/** The scopes, by index, whose ranges hold lines of `hunk`. An unnamed file has no matching range. */
function hunkScopes(
  scopes: readonly { ranges: ScopeSite[] }[],
  path: string | undefined,
  hunk: DiffHunk,
): number[] {
  if (path === undefined) {
    return []
  }
  const lines = hunkRange(hunk)
  return scopes.flatMap(({ ranges }, index) => {
    if (ranges.some((range) => rangeHolds(range, path, lines))) {
      return [index]
    }
    return []
  })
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
        const shown = file.hunks.filter((hunk) => {
          const holders = hunkScopes(scopes, file.path, hunk)
          return holders.length === 0 || holders.includes(index)
        })
        if (shown.length === 0 && file.hunks.length > 0) {
          return []
        }
        return [diffFileText(file, shown)]
      })
      .join("\n"),
  )
}

/**
 * Whether a finding's cited location lies in the task's changes: any line of a cited range does, a location that
 * cannot be read does, and so does a file no named change matches while a change's own file cannot be named.
 */
function atChangedCode(finding: Finding, changed: ChangedLines): boolean {
  const site = findingSite(finding)
  if (site === undefined) {
    return true
  }
  const paths = [...changed.keys()].filter((path) => sameFile(path, site.path))
  if (paths.length === 0) {
    return changed.has(UNNAMED_FILE)
  }
  const { lines } = site
  if (lines === undefined) {
    return true
  }
  const first = Math.min(...lines)
  const last = Math.max(...lines)
  return paths.some((path) =>
    (changed.get(path) ?? []).some(([start, end]) => first <= end && start <= last),
  )
}

/** Whether the scopes cover every report of a class, including reports from later scopes. */
function scopeCoversFinding<T extends { ranges: ScopeSite[] }>(
  scopes: readonly T[],
  finding: LedgerFinding,
): boolean {
  return classReports(finding).every((report) => {
    const site = findingSite(report)
    return (
      site !== undefined &&
      scopes.some((scope) => scope.ranges.some((range) => sameFile(range.file, site.path)))
    )
  })
}

/** Whether any open ledger entry is fileless or cites a file outside every range in `scopes`. */
function hasUncoveredLedgerEntry<T extends { ranges: ScopeSite[] }>(
  ledger: readonly LedgerFinding[],
  scopes: readonly T[],
): boolean {
  return ledger.some((entry) => !scopeCoversFinding(scopes, entry))
}

/** Even a single range needs a reviewer for changes it cannot show, including file metadata. */
function needsCrossCuttingReview(
  scopes: readonly { ranges: ScopeSite[] }[],
  ledger: readonly LedgerFinding[],
  diff: string,
): boolean {
  if (scopes.length >= 2 || hasUncoveredLedgerEntry(ledger, scopes)) {
    return true
  }
  return diffFiles(diff).some(
    (file) =>
      file.hunks.length === 0 ||
      file.header.some((line) => FILE_METADATA.test(line)) ||
      file.hunks.some((hunk) => hunkScopes(scopes, file.path, hunk).length === 0),
  )
}

export {
  atChangedCode,
  type ChangedLines,
  changedLinesOf,
  changesByScope,
  hasUncoveredLedgerEntry,
  type LaterChanges,
  laterChanges,
  needsCrossCuttingReview,
  scopeCoversFinding,
  touchedScopes,
}
