import { DEFAULT_FINDING_SEVERITY, type Finding } from "./types.ts"

/** Indentation aligning a numbered amendment finding's detail lines under its title. */
const AMENDMENT_DETAIL_INDENT = "   "

/**
 * Render one review finding as a single lossless bullet: severity, title,
 * location, the reviewer's requested fix and its evidence note, so fix passes
 * and re-reviews see exactly what the original reviewer reported.
 */
export function formatFinding(finding: Finding): string {
  let file: string
  if (finding.file) {
    file = ` (${finding.file})`
  } else {
    file = ""
  }
  let fix: string
  if (finding.fix) {
    fix = ` — fix: ${finding.fix}`
  } else {
    fix = ""
  }
  let note: string
  if (finding.note) {
    note = ` — note: ${finding.note}`
  } else {
    note = ""
  }
  return `- [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${file}${fix}${note}`
}

/**
 * Render one protected-record finding as a numbered entry carrying its title,
 * severity, file, evidence note and requested fix, so the amendment architect
 * can judge and report each finding separately.
 */
export function numberedAmendmentFinding(finding: Finding, index: number): string {
  return [
    `${index + 1}. Title: ${finding.title}`,
    `Severity: ${finding.severity ?? DEFAULT_FINDING_SEVERITY}`,
    `File: ${finding.file ?? "not specified"}`,
    `Finding: ${finding.note ?? "not specified"}`,
    `Required change: ${finding.fix ?? "not specified"}`,
  ].join(`\n${AMENDMENT_DETAIL_INDENT}`)
}
