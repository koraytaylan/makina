/**
 * The task review's bounded scopes: the changed content a reviewer judges one range at a time, so a
 * strict contract's defect classes are enumerated completely instead of sampled from a whole diff.
 */
import type { LedgerFinding } from "./checkpointTypes.ts"
import { REVIEW_ID_KEY } from "./externalKeys.ts"
import { higherSeverity } from "./findingSeverity.ts"
import type { Finding } from "./types.ts"
import { type DiffHunk, diffFiles } from "./unifiedDiff.ts"

/**
 * Changed lines one scope holds. A scope small enough to judge exhaustively is the point: a reviewer
 * that sees a whole large diff reports the sites it happens to notice, and the class stays open.
 * Every scope is a fresh reviewer that reads the whole packet first, so the bound is also what a
 * review costs: at 60 lines three days of runs started 1,421 reviewers for 141 developer turns.
 */
const MAX_SCOPE_CHANGED_LINES = 120

/**
 * The most range scopes one round judges. A change past `MAX_SCOPE_CHANGED_LINES` times this is
 * split evenly into this many larger scopes, so every changed line is still judged while a round's
 * reviewers stop growing with the change: a 42,969-line generated record once started 363 of them.
 */
const MAX_REVIEW_SCOPES = 24

/** A line the change added: the file it is in, its new-file line number, and its text. */
interface AddedRow {
  file: string
  line: number
  text: string
}

/** A line the change removed, which has no new-file line of its own. */
interface RemovedRow {
  file: string
  line?: undefined
  /** The new-file line it was removed at: the line that took its place, or the one before the gap it left. */
  removedAt: number
  text: string
}

/** One changed line. */
type ChangedRow = AddedRow | RemovedRow

/** One bounded scope of a task's changed content, judged by its own fresh reviewer. */
interface TaskReviewScope {
  /** The scope's id, echoed in its reviewer's verdict so the host can prove the scope was judged. */
  id: string
  /** The ranges the scope covers, one per file it touches. */
  ranges: ScopeRange[]
  /** The changed lines the scope holds. */
  material: ChangedRow[]
  /** Whether the scope judges what spans scopes rather than one range. */
  crossCutting?: boolean
}

/** The lines of one file a scope covers. */
interface ScopeRange {
  file: string
  start: number
  end: number
}

/** The scope that judges what spans scopes: a behaviour stated in two places, a contradiction. */
const CROSS_CUTTING_SCOPE_ID = "cross-cutting"

/** The receipt a scope's reply must carry for the host to match it to that scope. */
interface ScopeReceipt {
  /** Whether the reply's `review_id` names the scope it judged. */
  matches: (reviewId: unknown) => boolean
}

/** The changed rows of one hunk of `file`; Git's note of a missing final newline is no row. */
function hunkRows(file: string, hunk: DiffHunk): ChangedRow[] {
  const rows: ChangedRow[] = []
  let line = hunk.newStart
  for (const text of hunk.body) {
    if (text.startsWith("+")) {
      rows.push({ file, line, text: text.slice(1) })
      line += 1
    } else if (text.startsWith("-")) {
      rows.push({ file, removedAt: line, text: text.slice(1) })
    }
  }
  return rows
}

/**
 * The changed rows of a unified diff with no context, so every changed line is its own hunk
 * and a scope's rows are exactly the change.
 */
function changedRows(diff: string): ChangedRow[] {
  return diffFiles(diff).flatMap((file) =>
    file.hunks.flatMap((hunk) => hunkRows(file.path ?? "", hunk)),
  )
}

/**
 * The scopes a task's changed content is judged in: bounded ranges of changed lines, so a reviewer
 * sees a unit it can judge exhaustively, and never more than `MAX_REVIEW_SCOPES` of them. One scope
 * means the whole change fits a reviewer.
 */
function taskReviewScopes(diff: string): TaskReviewScope[] {
  const rows = changedRows(diff)
  const limit = Math.max(MAX_SCOPE_CHANGED_LINES, Math.ceil(rows.length / MAX_REVIEW_SCOPES))
  const scopes: TaskReviewScope[] = []
  for (let index = 0; index < rows.length; index += limit) {
    const block = rows.slice(index, index + limit)
    scopes.push({
      id: `S${scopes.length + 1}`,
      ranges: scopeRanges(block),
      material: block,
    })
  }
  return scopes
}

/** The new-file line a row sits at. */
function rowPlace(row: ChangedRow): number {
  if ("removedAt" in row) {
    return row.removedAt
  }
  return row.line
}

/** The ranges of the files a scope's rows cover: each from the first to the last new-file line its rows sit at. */
function scopeRanges(rows: readonly ChangedRow[]): ScopeRange[] {
  const ranges: ScopeRange[] = []
  for (const row of rows) {
    const at = rowPlace(row)
    const known = ranges.find((range) => range.file === row.file)
    if (known === undefined) {
      ranges.push({ file: row.file, start: at, end: at })
    } else {
      known.start = Math.min(known.start, at)
      known.end = Math.max(known.end, at)
    }
  }
  return ranges
}

/**
 * The scope's changed lines as its reviewer reads them. Each file's name is written once, on a `==> path <==` line,
 * and its rows follow: `line: text` for a line the change added, `-: text` for one it removed.
 */
function scopeMaterial(scope: TaskReviewScope): string {
  const lines: string[] = []
  let file: string | undefined
  for (const row of scope.material) {
    if (row.file !== file) {
      ;({ file } = row)
      lines.push(`==> ${file} <==`)
    }
    lines.push(`${row.line ?? "-"}: ${row.text}`)
  }
  return lines.join("\n")
}

/** The scope's ranges as the reviewer reads them: `file lines A-B`. */
function scopeDescription(scope: TaskReviewScope): string {
  return scope.ranges.map((range) => `${range.file} lines ${range.start}-${range.end}`).join(", ")
}

/**
 * The scopes' findings as one list of defect classes: the same class reported by several scopes is
 * one class, and its sites are all of them, so the fixer closes the class in one pass.
 */
function aggregateScopeFindings(perScope: readonly (readonly Finding[])[]): LedgerFinding[] {
  const classes = new Map<string, LedgerFinding>()
  for (const findings of perScope) {
    for (const finding of findings) {
      const known = classes.get(finding.title)
      if (known === undefined) {
        classes.set(finding.title, { ...finding })
      } else {
        mergeScopeFinding(known, finding)
      }
    }
  }
  return [...classes.values()]
}

/** Preserve site, fix and note together. Only the class carries the round-local ids it replaces. */
function mergeScopeFinding(known: LedgerFinding, finding: LedgerFinding): void {
  const { additionalReports, restates, ...report } = finding
  known.severity = higherSeverity(known.severity, report.severity)
  known.additionalReports ??= []
  known.additionalReports.push(report)
  for (const other of additionalReports ?? []) {
    known.additionalReports.push(other)
  }
  if (restates !== undefined) {
    known.restates = [known.restates, restates].filter(Boolean).join(", ")
  }
}

function classReports(entry: LedgerFinding): Finding[] {
  return [entry, ...(entry.additionalReports ?? [])]
}

/**
 * The receipt rule for one range scope's verdict: it names the scope it judged, so a verdict the
 * host cannot match to a scope never counts as that scope's coverage.
 */
function scopeReceiptInstructions(id: string): string {
  return `Your reply must name the scope you judged: include "${REVIEW_ID_KEY}": ${JSON.stringify(id)} beside "verdict" and "findings" in the same JSON object, copied exactly as written here. A reply that names another scope, or names none, does not count as this scope's review.`
}

/**
 * The receipt rule for the cross-cutting scope's verdict: it names the whole-change scope it
 * judged. Its reply counts as that judgement whatever it names, because the reviewer held the
 * whole change; only a receipt naming a narrower range scope says it judged that range instead.
 */
function crossCuttingReceiptInstructions(id: string): string {
  return `Your reply must name the scope you judged: include "${REVIEW_ID_KEY}": ${JSON.stringify(id)} beside "verdict" and "findings" in the same JSON object, copied exactly as written here. You judged the whole change, so any other name still counts as your review.`
}

/**
 * A receipt token compared without case or separators, so "S1", "s-1" and "S_1" are one scope and
 * a reviewer that reformats the id it was given still names the scope it judged.
 */
function receiptKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, "")
}

/**
 * The receipt rule of one scope of a round. A range scope's reply must name that scope, so the
 * host can never match a reply to a range it did not judge. The cross-cutting scope held the whole
 * change, so its reply is that judgement unless it names a narrower range scope, which says it
 * judged that range instead.
 */
function scopeReceipt(scope: TaskReviewScope, rangeScopeIds: readonly string[]): ScopeReceipt {
  if (scope.crossCutting === true) {
    const narrower = new Set(rangeScopeIds.map(receiptKey))
    return {
      matches: (reviewId) => !(typeof reviewId === "string" && narrower.has(receiptKey(reviewId))),
    }
  }
  const id = receiptKey(scope.id)
  return {
    matches: (reviewId) => typeof reviewId === "string" && receiptKey(reviewId) === id,
  }
}

/**
 * The receipt instruction of one scope: how its reviewer must name the scope it judged. The packet
 * carries it and the format correction repeats it, so both name the scope the same way.
 */
function scopeReceiptInstruction(id: string, crossCutting?: boolean): string {
  if (crossCutting === true) {
    return crossCuttingReceiptInstructions(id)
  }
  return scopeReceiptInstructions(id)
}

export type { ScopeReceipt, TaskReviewScope }
export {
  aggregateScopeFindings,
  CROSS_CUTTING_SCOPE_ID,
  changedRows,
  classReports,
  MAX_REVIEW_SCOPES,
  MAX_SCOPE_CHANGED_LINES,
  mergeScopeFinding,
  scopeDescription,
  scopeMaterial,
  scopeReceipt,
  scopeReceiptInstruction,
  scopeReceiptInstructions,
  taskReviewScopes,
}
