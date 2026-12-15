import { runReason } from "@makina/core/dashboardRun.ts"
import { metricsLabel } from "@makina/core/dashboardTaskStatus.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type CliRenderer, type RGBA, SyntaxStyle } from "@opentui/core"
import { createMemo, onCleanup } from "solid-js"

const DASHBOARD_REFRESH_INTERVAL_MS = 2000
const DASHBOARD_IDLE_REFRESH_INTERVAL_MS = 10_000
/** Sidebar suffix for a plan still on an unapproved planning branch. */
const PLAN_ENTRY_PENDING_SUFFIX = " · pending"
/** Sidebar suffix for a planning branch whose authoring has no reviewed head yet. */
const PLAN_ENTRY_AUTHORING_SUFFIX = " · unreviewed"
const PLAN_ENTRY_DRAFT_SUFFIX = " · draft"
const PLAN_ENTRY_INVALID_SUFFIX = " · invalid"
const PLAN_ENTRY_BLOCKED_SUFFIX = " · blocked"
const DASHBOARD_TITLE = "Makina"
const NO_TASK_PACKETS_LABEL = "No task packets found."
const UNRESOLVED_LABEL = "Unresolved"
/** What the footer adds when the settings name a tracker, whose work the `w` key shows. */
const DASHBOARD_WORK_HINT = "w tracker work"
const DASHBOARD_FOOTER_HINT =
  "↑↓ navigate · →/enter expand/open · ← collapse/back/close · tab pane · i run/resume · s stop · t retry failed task · r refresh · esc/q close"

/** Host-derived palette shared by dashboard layout and selection rendering. */
interface DashboardTheme {
  fg: RGBA | string
  muted: RGBA | string
  accent: RGBA | string
  raised: RGBA | string
  selected: RGBA | string
  background: RGBA | string
  success: RGBA | string
  error: RGBA | string
  warning: RGBA | string
  info: RGBA | string
}

function dashboardTheme(context: TuiContext): () => DashboardTheme {
  return createMemo(() => ({
    fg: context.theme.text.base,
    muted: context.theme.text.muted,
    accent: context.theme.hue.accent[400],
    raised: context.theme.background.raised.base,
    selected: context.theme.background.raised.high,
    background: context.theme.background.base,
    success: context.theme.text.feedback.success.base,
    error: context.theme.text.feedback.error.base,
    warning: context.theme.text.feedback.warning.base,
    info: context.theme.text.feedback.info.base,
  }))
}

/**
 * Whether a live run's checkpoint phase only repeats the word its execution
 * label was derived from (`running · running`, `stop requested · stopping`).
 * Any other phase adds information and is kept: `integrating` or `registered`
 * under `running`, and `running` under `stop requested` while a stop marker
 * exists but the checkpoint has not yet moved to stopping.
 */
function phaseRepeatsExecution(
  execution: DashboardPlan["execution"],
  phase: NonNullable<DashboardPlan["checkpoint"]>["phase"],
): boolean {
  return (
    (execution === "running" && phase === "running") ||
    (execution === "stop requested" && phase === "stopping")
  )
}

/**
 * One plan's execution state with its cause. A live run names its phase and
 * every in-flight task (concurrent runs have several, and naming only one would
 * hide the rest), plus an unreadable checkpoint or plan record so a corrupt
 * record of a live run never reads as a healthy one. Any other state names its
 * primary cause and still flags an unreadable plan record that cause would
 * hide, since its counts come from that partial record; callers bound the
 * label to their width.
 */
function executionLabel(plan: DashboardPlan): string {
  const phase = plan.checkpoint?.phase
  if (plan.execution === "running" || plan.execution === "stop requested") {
    const active = Object.entries(plan.checkpoint?.tasks ?? {})
      .filter(([, state]) => state.stage !== "done" && state.stage !== "failed")
      .map(([id, state]) => `${id} (${state.stage})`)
    const parts = [plan.execution, ...runMetricsPart(plan)]
    if (phase && !phaseRepeatsExecution(plan.execution, phase)) {
      parts.push(phase)
    }
    if (active.length > 0) {
      parts.push(active.join(", "))
    }
    if (plan.checkpointError) {
      parts.push(`checkpoint unreadable: ${truncateReason(plan.checkpointError)}`)
    }
    parts.push(...unreadableRecordPart(plan.readError))
    return parts.join(" · ")
  }
  const primary = runReason(plan.lockError, plan.checkpoint, plan.checkpointError)
  const reason = primary ?? plan.readError
  const parts = [plan.execution, ...runMetricsPart(plan)]
  if (reason) {
    parts.push(truncateReason(reason))
  }
  if (primary !== undefined) {
    parts.push(...unreadableRecordPart(plan.readError))
  }
  return parts.join(" · ")
}

/** The execution-label part giving the run's elapsed time and token total, if any are known. */
function runMetricsPart(plan: DashboardPlan): string[] {
  const metrics = metricsLabel(plan)
  if (metrics === "") {
    return []
  }
  return [metrics]
}

/** The execution-label part flagging an unreadable plan record, if any. */
function unreadableRecordPart(readError: string | undefined): string[] {
  if (readError) {
    return [`unreadable: ${truncateReason(readError)}`]
  }
  return []
}

/** Allocate syntax styling on the renderer's runtime and destroy replaced or unmounted styles reactively. */
function dashboardSyntax(context: TuiContext, renderer: CliRenderer): () => SyntaxStyle {
  return createMemo(() => {
    const { markdown, syntax, text } = context.theme
    // Construct styles with the same OpenTUI runtime that renders this component;
    // importing the theme generator also loads its separately pinned core runtime.
    const style = SyntaxStyle.fromTheme(
      [
        { scope: ["default"], style: { foreground: text.base } },
        { scope: ["markup.heading"], style: { foreground: markdown.heading, bold: true } },
        {
          scope: ["markup.bold", "markup.strong"],
          style: { foreground: markdown.strong, bold: true },
        },
        { scope: ["markup.italic"], style: { foreground: markdown.emphasis, italic: true } },
        {
          scope: ["markup.raw", "markup.raw.block", "markup.raw.inline"],
          style: { foreground: markdown.code },
        },
        {
          scope: ["markup.link", "markup.link.url"],
          style: { foreground: markdown.link, underline: true },
        },
        { scope: ["markup.list"], style: { foreground: markdown.listItem } },
        { scope: ["markup.quote"], style: { foreground: markdown.blockQuote, italic: true } },
        ...Object.entries(syntax).map(([scope, foreground]) => ({
          scope: [scope],
          style: { foreground },
        })),
      ],
      renderer.nativeScene,
    )
    onCleanup(() => style.destroy())
    return style
  })
}

/**
 * Distinguish proposal entries from the published plan that may share their
 * slug: pending batch plans and legacy drafts carry a visible suffix, and an
 * unreadable-record stand-in is never mislabeled as either.
 */
function planEntrySuffix(plan: DashboardPlan): string {
  if (plan.invalidRecord) {
    return PLAN_ENTRY_INVALID_SUFFIX
  }
  if (plan.dependencyBlockers !== undefined) {
    return PLAN_ENTRY_BLOCKED_SUFFIX
  }
  if (!plan.staged) {
    return ""
  }
  if (plan.planningBranch) {
    if (plan.planningAuthoring) {
      return PLAN_ENTRY_AUTHORING_SUFFIX
    }
    return PLAN_ENTRY_PENDING_SUFFIX
  }
  return PLAN_ENTRY_DRAFT_SUFFIX
}

function planCount(count: number): string {
  let choice7: "plans" | "plan"
  if (count === 1) {
    choice7 = "plan"
  } else {
    choice7 = "plans"
  }
  return `${count} ${choice7}`
}

export type { DashboardTheme }
export {
  DASHBOARD_FOOTER_HINT,
  DASHBOARD_IDLE_REFRESH_INTERVAL_MS,
  DASHBOARD_REFRESH_INTERVAL_MS,
  DASHBOARD_TITLE,
  DASHBOARD_WORK_HINT,
  dashboardSyntax,
  dashboardTheme,
  executionLabel,
  NO_TASK_PACKETS_LABEL,
  planCount,
  planEntrySuffix,
  UNRESOLVED_LABEL,
}
