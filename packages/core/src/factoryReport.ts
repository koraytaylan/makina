import { implementInvocation } from "./permissions.ts"
import type { ToolCalling } from "./types.ts"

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
  /** Text right after "stopped safely": a phase (" before the final plan gates") or progress (": 1/2 task(s) landed"). */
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

export type { StoppedReportFacts }
export { manualResumeAdvice, STOPPED_REPORT_SEPARATOR, stoppedReport }
