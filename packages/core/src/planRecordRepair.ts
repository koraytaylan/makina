/** Repairs an approved plan record from its committed progress, and checks that a run's STATUS.md only appends run notes. */
import { type Frontmatter, readFrontmatter, withFrontmatterBlock } from "./planFrontmatter.ts"
import type { DocumentKind } from "./planRecordDocuments.ts"
import { documentKind, maskPlanDocument } from "./planRecordDocuments.ts"
import { normalizePlanStatus, normalizeTaskStatus } from "./planStatus.ts"
import { documentLineEnding, factoryRunsSections } from "./status.ts"

// Text appended after existing content: nothing, or new lines rather than an extended last line.
const APPENDED_LINES = /^(?:$|\r?\n)/u

/**
 * Whether a STATUS.md revision differs from the approved one only by the
 * factory's status field and appended run notes: all approved text, including
 * any approved run notes and later sections, is preserved verbatim, and new
 * text appears only at the end of the Factory runs section (which may be added
 * as the document's last section).
 */
function statusRecordPreserved(approvedText: string, currentText: string): boolean {
  const approved = factoryRunsSections(maskPlanDocument("status", approvedText))
  const current = factoryRunsSections(maskPlanDocument("status", currentText))
  if (current.heading === undefined) {
    return approved.heading === undefined && approved.before === current.before
  }
  if (
    approved.before.trimEnd() !== current.before.trimEnd() ||
    approved.after.trimEnd() !== current.after.trimEnd()
  ) {
    return false
  }
  return appendsTo(current.runs, approved.runs)
}

/**
 * Whether `current` run notes keep every `approved` note verbatim and only add
 * whole lines after them; trailing whitespace is not content.
 */
function appendsTo(current: string, approved: string): boolean {
  const kept = approved.trimEnd()
  const extended = current.trimEnd()
  // Additions must start on a new line, so no approved run note can be extended in place.
  return extended.startsWith(kept) && APPENDED_LINES.test(extended.slice(kept.length))
}

function progressUpdates(kind: DocumentKind, text: string): Record<string, string> {
  if (kind === "other") {
    return {}
  }
  let parsed: Frontmatter | undefined
  try {
    parsed = readFrontmatter(text)
  } catch {
    // Unreadable progress carries nothing forward; the approved text is used as-is.
    return {}
  }
  if (!parsed) {
    return {}
  }
  const { meta } = parsed
  const updates: Record<string, string> = {}
  let status: "done" | "failed" | "todo" | "in_progress" | "in_review" | "completed" | undefined
  if (kind === "task") {
    status = normalizeTaskStatus(meta.status)
  } else {
    status = normalizePlanStatus(meta.status)
  }
  if (status) {
    updates.status = status
  }
  if (kind === "task" && typeof meta.merged_as === "string") {
    updates.merged_as = JSON.stringify(meta.merged_as)
  }
  return updates
}

/**
 * Rebuild approved requirements while retaining committed host-owned progress
 * and run notes. A STATUS.md keeps its approved text and later sections; the
 * current run notes replace the approved ones only when they extend them.
 * @param current The run's committed text, or `undefined` when it has none.
 * @param planRelPath The plan directory, which decides the document's role.
 */
function repairedPlanDocument(
  path: string,
  approved: string,
  current: string | undefined,
  planRelPath: string,
): string {
  if (current === undefined) {
    return approved
  }
  const kind = documentKind(path, planRelPath)
  const updates = progressUpdates(kind, current)
  // Every host-written break follows the approved record's line ending, so a CRLF record never gains bare LF.
  const eol = documentLineEnding(approved)
  let text = approved
  if (Object.keys(updates).length > 0) {
    text = withFrontmatterBlock(text, updates, eol)
  }
  if (kind !== "status") {
    return text
  }
  const notes = factoryRunsSections(current)
  if (notes.heading === undefined) {
    return text
  }
  const base = factoryRunsSections(text)
  // Without appended run notes the approved record is already the repaired one, kept byte for byte.
  if (notes.runs.trimEnd() === base.runs.trimEnd() || !appendsTo(notes.runs, base.runs)) {
    return text
  }
  const { runs } = notes
  let after: string
  if (base.after === "") {
    after = ""
  } else {
    after = `${eol}${base.after}`
  }
  return `${base.before.trimEnd()}${eol}${eol}${base.heading ?? notes.heading}${runs.trimEnd()}${eol}${after}`
}

export { repairedPlanDocument, statusRecordPreserved }
