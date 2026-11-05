import type { Checkpoint } from "./checkpointTypes.ts"
import { implementInvocation } from "./permissions.ts"
import { PLAN_STATUS_DOCUMENT } from "./planPaths.ts"
import type { Plan } from "./types.ts"
import { type Finding, NON_BLOCKING_SEVERITY, type ToolCalling } from "./types.ts"

const WHITESPACE_RUN_PATTERN = /\s+/gu

/**
 * The manual resume advice every stopped-run report ends with, worded for the
 * host's tool calling. The plugin strips this exact text when it schedules an
 * automatic resume on the same host, so reports and that notice share this one wording.
 */
function manualResumeAdvice(toolCalling: ToolCalling, slug: string): string {
  return `resume with ${implementInvocation(toolCalling, slug)}`
}

/** Separator between the parts of a stopped-run report, including its trailing resume advice. */
const STOPPED_REPORT_SEPARATOR = "; "

/** The facts one stopped-run report states around its shared skeleton. */
interface StoppedReportFacts {
  /** Text right after "stopped safely": a phase (" before integration review") or progress (": 1/2 task(s) landed"). */
  situation: string
  /** The actual stop cause the checkpoint records. */
  cause: string
  /** What the stop kept or left unlanded. */
  kept: string
  planBranch: string
}

/**
 * The single wording of every stopped-run report: situation, actual cause, what
 * was kept, the preserved plan branch and the {@link manualResumeAdvice}, each
 * joined by {@link STOPPED_REPORT_SEPARATOR} so the plugin strips the advice exactly.
 */
function stoppedReport(toolCalling: ToolCalling, slug: string, facts: StoppedReportFacts): string {
  return [
    `stopped safely${facts.situation}`,
    `reason: ${facts.cause}`,
    facts.kept,
    `the plan branch ${facts.planBranch} is preserved`,
    manualResumeAdvice(toolCalling, slug),
  ].join(STOPPED_REPORT_SEPARATOR)
}

/**
 * Suffix naming the last recorded integration action, or nothing when
 * integration never acted or the reported `detail` already names that action,
 * so a failure that is its own last action is never repeated in full.
 */
function lastIntegrationAction(checkpoint: Checkpoint, detail = ""): string {
  const last = checkpoint.integration?.lastDetail
  if (last && !detail.includes(last)) {
    return `; last action: ${last}`
  }
  return ""
}

/** One single-line `[severity] title (file)` entry per accepted minor finding, in review order. */
function followUpEntries(findings: readonly Finding[]): string[] {
  return findings.map(
    (finding) =>
      `[${finding.severity ?? NON_BLOCKING_SEVERITY}] ${singleLine(finding.title)}${(finding.file && ` (${singleLine(finding.file)})`) || ""}`,
  )
}

/** Collapse reviewer-supplied text to one line so it cannot break a record or commit layout. */
function singleLine(text: string): string {
  return text.replace(WHITESPACE_RUN_PATTERN, " ").trim()
}

/** The completion report's follow-up suffix, naming where the host recorded them. */
function followUpReport(findings: readonly Finding[], plan: Plan): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) {
    return ""
  }
  return `; ${entries.length} minor follow-up(s) recorded in ${plan.relPath}/${PLAN_STATUS_DOCUMENT} and the landing commit: ${entries.join("; ")}`
}

/** A landing commit body section listing accepted minor findings, or nothing when there are none. */
function followUpSection(findings: readonly Finding[]): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) {
    return ""
  }
  return `Follow-ups (minor integration findings accepted at review):\n${entries.map((entry) => `- ${entry}`).join("\n")}\n`
}

export type { StoppedReportFacts }
export {
  followUpEntries,
  followUpReport,
  followUpSection,
  lastIntegrationAction,
  manualResumeAdvice,
  STOPPED_REPORT_SEPARATOR,
  stoppedReport,
}
