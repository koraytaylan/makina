import { codePointPrefix } from "./excerpt.ts"
import { type Finding, NON_BLOCKING_SEVERITY } from "./types.ts"

/**
 * Prior findings are verification context, not a second full evidence
 * transcript: a compacted note holds at most this many UTF-16 code units,
 * including its truncation marker.
 */
const PRIOR_FINDING_NOTE_LIMIT = 1000

/** Appended to a prior-finding note that was cut to {@link PRIOR_FINDING_NOTE_LIMIT}. */
const PRIOR_FINDING_TRUNCATION_MARKER = "…"

/** Minor observations are recorded follow-ups; blockers and majors must be fixed. */
function blockingFindings(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.severity !== NON_BLOCKING_SEVERITY)
}

/**
 * Bound prior-finding prose before carrying it into the next delta packet: an
 * over-long note keeps whole code points only and, with its marker, fits
 * {@link PRIOR_FINDING_NOTE_LIMIT}, so no lone surrogate reaches the
 * checkpoint, the accepted follow-ups or the next review packet.
 */
function compactFindings(findings: Finding[]): Finding[] {
  return findings.map((finding) => {
    if (finding.note && finding.note.length > PRIOR_FINDING_NOTE_LIMIT) {
      return { ...finding, note: compactNote(finding.note) }
    }
    return finding
  })
}

/** Cut an over-long note on a code point boundary and mark the cut. */
function compactNote(note: string): string {
  const kept = codePointPrefix(
    note,
    PRIOR_FINDING_NOTE_LIMIT - PRIOR_FINDING_TRUNCATION_MARKER.length,
  )
  return `${kept}${PRIOR_FINDING_TRUNCATION_MARKER}`
}

export { blockingFindings, compactFindings, PRIOR_FINDING_NOTE_LIMIT }
