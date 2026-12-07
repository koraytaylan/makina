import { isDeepStrictEqual } from "node:util"
import { sameDashboardPlans } from "@makina/core/dashboard.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import type { TimelineView, WaveRow } from "@makina/core/dashboardWaveTypes.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createSignal } from "solid-js"

/** Timeline layout whose rows carry the dashboard's own task records. */
type PlanTimeline = TimelineView<DashboardTask>
/** One timeline row carrying its exact dashboard task record. */
type PlanWaveRow = WaveRow<DashboardTask>

interface TimelineItem {
  groupKey: string
  row?: PlanWaveRow
}

/** Reactive dashboard state created once per mounted dashboard. */
type DashboardSignals = ReturnType<typeof createDashboardSignals>
/** Markdown for one plan document or task packet; a failed read is never shown as empty. */
function fileMarkdown(file: DashboardPlan["files"][number]): string {
  if (file.unreadable !== undefined) {
    return `# ${file.path}\n\n_This file could not be read: ${file.unreadable}_`
  }
  return `# ${file.path}\n\n${file.content || "_This file is empty._"}`
}

/**
 * The TUI's selected model as a session-create model ref, or undefined when
 * nothing is selected. Sessions makina creates are pinned to it: a model-less
 * session is resolved by the host to an arbitrary catalog default the user
 * never chose.
 */
/** Repository and owning session context for a full-screen dashboard panel. */
interface MakinaDashboardProps {
  root: string
  [SESSION_ID_FIELD]: string
  panelWidth: number
  onClose: () => void
  context: TuiContext
}

/** Reload entry point; a periodic poll skips while another load is in flight. */
type DashboardReload = (options?: { poll?: boolean }) => Promise<void>

function createDashboardSignals() {
  // Polls usually return an unchanged snapshot; keep the old array so views are not rebuilt.
  const [plans, setPlans] = createSignal<DashboardPlan[]>([], { equals: sameDashboardPlans })
  // The tracker's work, none when the plans are the source; equal looks keep the old value.
  const [work, setWork] = createSignal<DashboardWork | undefined>(undefined, {
    equals: isDeepStrictEqual,
  })
  const [showWork, setShowWork] = createSignal(false)
  const [selected, setSelected] = createSignal(0)
  const [expanded, setExpanded] = createSignal<string[]>([])
  const [branches, setBranches] = createSignal<string[]>([])
  const [timelineSelected, setTimelineSelected] = createSignal(0)
  const [timelineFile, setTimelineFile] = createSignal<string>()
  const [collapsedWorkstreams, setCollapsedWorkstreams] = createSignal<string[]>([])
  const [focusedPane, setFocusedPane] = createSignal<"plans" | "details">("plans")
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  return {
    plans,
    setPlans,
    work,
    setWork,
    showWork,
    setShowWork,
    selected,
    setSelected,
    expanded,
    setExpanded,
    branches,
    setBranches,
    timelineSelected,
    setTimelineSelected,
    timelineFile,
    setTimelineFile,
    collapsedWorkstreams,
    setCollapsedWorkstreams,
    focusedPane,
    setFocusedPane,
    loading,
    setLoading,
    error,
    setError,
  }
}

export type {
  DashboardReload,
  DashboardSignals,
  MakinaDashboardProps,
  PlanTimeline,
  PlanWaveRow,
  TimelineItem,
}
export { createDashboardSignals, fileMarkdown }
