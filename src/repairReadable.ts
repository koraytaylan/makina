/** The chat's text for a repair's replies: an architect's report or a reviewer's verdict, never raw JSON. */

import { disprovedCompletion, parseDeveloperReport } from "./developerReport.ts"
import { structuredReply } from "./structuredReply.ts"
import type { Finding, Verdict } from "./types.ts"
import { parseVerdict } from "./verdict.ts"

/** The reviewer's structured reply and its verdict, parsed together so one implies the other. */
function parseReview(
  reply: string,
): { review: Record<string, unknown>; verdict: Verdict } | undefined {
  const review = structuredReply(reply)
  let choice: Verdict | null
  if (review) {
    choice = parseVerdict(JSON.stringify(review))
  } else {
    choice = null
  }
  const verdict = choice
  if (review && verdict) {
    return { review, verdict }
  }
  return undefined
}

/** Append a titled bullet list to `lines`; an empty list adds nothing. */
function appendItems(lines: string[], title: string, items: readonly string[]): void {
  if (items.length === 0) {
    return
  }
  lines.push(`${title}:`, ...items.map((item) => `- ${item}`))
}

/**
 * An architect's repair report as the chat reads it: its status and summary, then its lists,
 * never the raw JSON. A reply that is not a report is returned as written.
 */
function readableRepairReply(reply: string): string {
  const report = parseDeveloperReport(reply) ?? disprovedCompletion(reply)
  if (!report) {
    return reply.trim()
  }
  const lines = [`${outcomeWord(report.status)}: ${report.summary}`]
  appendItems(lines, "Tried", report.attempted)
  if (report.reason !== "") {
    lines.push(`Reason: ${report.reason}`)
  }
  appendItems(lines, "Still failing", report.failed)
  return lines.join("\n")
}

/** A reviewer's verdict as the chat reads it: the verdict, then each finding; a reply that is not a verdict is returned as written. */
function readableReviewReply(reply: string): string {
  const parsed = parseReview(reply)
  if (!parsed) {
    return reply.trim()
  }
  const lines = [`Verdict: ${parsed.verdict.verdict}`]
  const targets = reviewTargets(parsed.review)
  if (targets.length > 0) {
    lines.push(`Targets: ${targets.join(", ")}`)
  }
  appendItems(lines, "Findings", parsed.verdict.findings.map(findingLine))
  return lines.join("\n")
}

/** The word a repair report's status reads as in the chat. */
function outcomeWord(status: string): string {
  if (status === "COMPLETE") {
    return "Architect reports complete"
  }
  return "Architect reports not complete"
}

/** The plan targets a review names, as text; an absent or non-list field names none. */
function reviewTargets(review: Record<string, unknown>): string[] {
  if (!Array.isArray(review.targets)) {
    return []
  }
  return review.targets.map(String)
}

/** One finding as a single line: its title, the file it cites, and the fix it asks for. */
function findingLine(finding: Finding): string {
  let where = ""
  if (finding.file !== undefined) {
    where = ` (${finding.file})`
  }
  let fix = ""
  if (finding.fix !== undefined) {
    fix = `. Fix: ${finding.fix}`
  }
  return `${finding.title}${where}${fix}`
}

/** Any repair or review reply as the chat reads it: a report or verdict as text, anything else as written. */
function readableReply(reply: string): string {
  if (parseDeveloperReport(reply)) {
    return readableRepairReply(reply)
  }
  if (parseReview(reply)) {
    return readableReviewReply(reply)
  }
  return reply.trim()
}

export { parseReview, readableRepairReply, readableReply, readableReviewReply }
