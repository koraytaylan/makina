import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type CliRenderer, type RGBA, type ScrollBoxRenderable, SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js"
import { requestStop, runLockIsLive } from "./checkpoint.ts"
import {
  checkoutRoot,
  type DashboardPlan,
  type DashboardTask,
  executionMayBeLive,
  loadDashboardPlans,
  runReason,
  sameDashboardPlans,
} from "./dashboard.ts"
import {
  DASHBOARD_DETAIL_ID,
  DASHBOARD_SIDEBAR_ID,
  DASHBOARD_TIMELINE_SELECTED_ID,
  dashboardLabelLimit,
  dashboardSidebarWidth,
  detailContentWidth,
} from "./dashboardLayout.ts"
import {
  chartTaskStatus,
  dashboardTaskStatus,
  TASK_STATUS_WIDTH,
  taskCountWithGated,
  taskTitleLabel,
} from "./dashboardTaskStatus.ts"
import {
  flattenTree,
  planIdentity,
  relocateTreeSelection,
  type TreeItem,
  taskTreeOption,
  treeBranchKey,
  treeMarker,
  treeParentIndex,
  treeSelectionKey,
} from "./dashboardTree.ts"
import {
  chartBarTail,
  type TimelineView,
  timelineView,
  truncateLabel,
  truncateReason,
  type WaveRow,
  type WaveStatus,
} from "./dashboardWaves.ts"
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"
import {
  invokingLocation,
  READABLE_TOAST_DURATION_MS,
  registerMakinaCommands,
} from "./tuiCommand.ts"
import type { ModelRef } from "./types.ts"

const DASHBOARD_REFRESH_INTERVAL_MS = 2000
/** Sidebar suffix for a plan still on an unapproved planning branch. */
const PLAN_ENTRY_PENDING_SUFFIX = " · pending"
const PLAN_ENTRY_DRAFT_SUFFIX = " · draft"
const PLAN_ENTRY_INVALID_SUFFIX = " · invalid"
const TIMELINE_ROW_INDENT = "  "
const TIMELINE_ROW_NAME = "Timeline"
const DASHBOARD_FOOTER_HINT =
  "↑↓ navigate · →/enter expand/open · ← collapse/back/close · tab pane · i run/resume · s stop · r refresh · esc/q close"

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
/** Tree-derived selection accessors over the dashboard state. */
type DashboardSelection = ReturnType<typeof dashboardSelection>
/** Timeline-pane navigation over the selected plan's timeline. */
type DashboardTimelineNavigation = ReturnType<typeof dashboardTimelineNavigation>

/** Collapse identity of one timeline workstream, scoped to its plan entry's identity. */
function workstreamCollapseKey(owner: string, groupKey: string): string {
  return JSON.stringify([owner, groupKey])
}

/** Predicate telling whether a timeline workstream of the given plan entry is collapsed. */
function workstreamCollapsed(
  collapsedWorkstreams: () => string[],
  owner: () => string,
): (groupKey: string) => boolean {
  return (groupKey) => collapsedWorkstreams().includes(workstreamCollapseKey(owner(), groupKey))
}

/** Position-independent identity of a timeline row: its group plus its packet source. */
function timelineItemKey(item: TimelineItem): string {
  return JSON.stringify([item.groupKey, item.row?.task.filePath ?? null])
}

/** Markdown for one plan document or task packet; a failed read is never shown as empty. */
function fileMarkdown(file: DashboardPlan["files"][number]): string {
  if (file.unreadable !== undefined) {
    return `# ${file.path}\n\n_This file could not be read: ${file.unreadable}_`
  }
  return `# ${file.path}\n\n${file.content || "_This file is empty._"}`
}

function dashboardTimelineNavigation(options: {
  state: DashboardSignals
  selection: DashboardSelection
  views: () => PlanTimeline[]
}) {
  const { state, selection, views } = options
  const view = () => views()[selection.activeItem()?.planIndex ?? -1]
  const owner = () => planIdentity(selection.current()!)
  const collapsed = workstreamCollapsed(state.collapsedWorkstreams, owner)
  const items = createMemo(() => timelineItems(view(), collapsed))
  const selected = createMemo(() => items()[Math.min(state.timelineSelected(), items().length - 1)])
  const setCollapsed = (key: string, value: boolean) =>
    setWorkstreamCollapsed(state, owner(), key, value)
  const enter = () => {
    state.setTimelineFile(undefined)
    state.setTimelineSelected(0)
    state.setFocusedPane("details")
  }
  const right = () => {
    const item = selected()
    if (!item) return
    if (!item.row) return setCollapsed(item.groupKey, false)
    state.setTimelineFile(item.row.task.filePath)
  }
  const left = () => {
    if (state.timelineFile()) return state.setTimelineFile(undefined)
    const item = selected()
    if (item && view()?.grouped && (item.row || !collapsed(item.groupKey))) {
      const parentIndex = items().findIndex((entry) => entry.groupKey === item.groupKey)
      setCollapsed(item.groupKey, true)
      state.setTimelineSelected(parentIndex)
      return
    }
    state.setFocusedPane("plans")
  }
  return {
    enter,
    right,
    left,
    browsing: () => selection.activeItem()?.kind === "timeline" && !state.timelineFile(),
    selected,
    move: (delta: number) => {
      const count = items().length
      if (count)
        state.setTimelineSelected(
          (Math.min(state.timelineSelected(), count - 1) + delta + count) % count,
        )
    },
    isSelected: (groupKey: string, row?: PlanWaveRow) =>
      state.focusedPane() === "details" &&
      selected()?.groupKey === groupKey &&
      selected()?.row === row,
    fileDetail: () => timelineFileDetail(selection, state.timelineFile()),
    clearFile: () => state.setTimelineFile(undefined),
    /** The selected timeline row, captured before a reload. */
    selectedItem: () => selected(),
    /** Reselect a captured timeline row (or its group header) after rows were rebuilt. */
    restore: (previous: TimelineItem | undefined) =>
      restoreTimelineSelection(items(), previous, state.setTimelineSelected),
  }
}

function restoreTimelineSelection(
  items: TimelineItem[],
  previous: TimelineItem | undefined,
  select: (index: number) => unknown,
): void {
  if (!previous) {
    return
  }
  const key = timelineItemKey(previous)
  const index = items.findIndex((item) => timelineItemKey(item) === key)
  const header = items.findIndex((item) => !item.row && item.groupKey === previous.groupKey)
  if (index >= 0) {
    select(index)
  } else if (header >= 0) {
    select(header)
  }
}

function setWorkstreamCollapsed(
  state: DashboardSignals,
  owner: string,
  key: string,
  value: boolean,
): void {
  const identity = workstreamCollapseKey(owner, key)
  state.setCollapsedWorkstreams((keys) =>
    value ? [...new Set([...keys, identity])] : keys.filter((entry) => entry !== identity),
  )
}

function timelineItems(
  view: PlanTimeline | undefined,
  collapsed: (key: string) => boolean,
): TimelineItem[] {
  return (
    view?.groups.flatMap((group) => [
      ...(view.grouped ? [{ groupKey: group.key }] : []),
      ...(view.grouped && collapsed(group.key)
        ? []
        : group.rows.map((row) => ({ groupKey: group.key, row }))),
    ]) ?? []
  )
}

function timelineFileDetail(selection: DashboardSelection, path?: string) {
  const file = selection.current()?.files.find((entry) => entry.path === path)
  return selection.activeItem()?.kind === "timeline" && file ? fileMarkdown(file) : undefined
}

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

function dashboardTheme(context: TuiContext): DashboardTheme {
  return {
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
  }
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

function executionLabel(plan: DashboardPlan): string {
  const phase = plan.checkpoint?.phase
  if (plan.execution === "running" || plan.execution === "stop requested") {
    const active = Object.entries(plan.checkpoint?.tasks ?? {})
      .filter(([, state]) => state.stage !== "done" && state.stage !== "failed")
      .map(([id, state]) => `${id} (${state.stage})`)
    const parts = [
      plan.execution,
      ...(phase && !phaseRepeatsExecution(plan.execution, phase) ? [phase] : []),
      ...(active.length > 0 ? [active.join(", ")] : []),
      ...(plan.checkpointError
        ? [`checkpoint unreadable: ${truncateReason(plan.checkpointError)}`]
        : []),
      ...unreadableRecordPart(plan.readError),
    ]
    return parts.join(" · ")
  }
  const primary = runReason(plan.lockError, plan.checkpoint, plan.checkpointError)
  const reason = primary ?? plan.readError
  return [
    plan.execution,
    ...(reason ? [truncateReason(reason)] : []),
    ...(primary === undefined ? [] : unreadableRecordPart(plan.readError)),
  ].join(" · ")
}

/** The execution-label part flagging an unreadable plan record, if any. */
function unreadableRecordPart(readError: string | undefined): string[] {
  return readError ? [`unreadable: ${truncateReason(readError)}`] : []
}

/**
 * Refuse a session creation that has no selected model, for long enough to
 * read the reason; every refusal of the same kind stays on screen alike.
 */
function showModelRequiredToast(context: TuiContext, message: string): void {
  context.ui.toast.show({
    title: "Select a model first",
    message,
    variant: "error",
    duration: READABLE_TOAST_DURATION_MS,
  })
}

/**
 * The TUI's selected model as a session-create model ref, or undefined when
 * nothing is selected. Sessions makina creates are pinned to it: a model-less
 * session is resolved by the host to an arbitrary catalog default the user
 * never chose.
 */
function selectedModelRef(context: TuiContext): ModelRef | undefined {
  const current = context.ui.model.current()
  if (!(current?.providerID && current.modelID)) {
    return undefined
  }
  return current.variant === undefined
    ? { providerID: current.providerID, id: current.modelID }
    : {
        providerID: current.providerID,
        id: current.modelID,
        variant: current.variant,
      }
}

/** Repository and owning session context for a full-screen dashboard panel. */
export interface MakinaDashboardProps {
  root: string
  sessionID: string
  panelWidth: number
  onClose: () => void
  context: TuiContext
}

/** Render periodically refreshed plan state with run/resume and confirmed immediate-stop actions. */
export function MakinaDashboard(props: MakinaDashboardProps) {
  const renderer = useRenderer()
  const state = createDashboardSignals()
  const views = createMemo(() =>
    state
      .plans()
      .map((plan) =>
        timelineView(plan.tasks, detailContentWidth(props.panelWidth) - TASK_STATUS_WIDTH),
      ),
  )
  const selection = dashboardSelection({ ...state, views })
  const timeline = dashboardTimelineNavigation({ state, selection, views })
  const reload = dashboardReloader({ props, state, selection, timeline })
  refreshDashboardPeriodically(reload)
  const actions = dashboardActions({ props, state, selection, reload })
  registerDashboardKeys({
    context: props.context,
    props,
    timeline,
    current: selection.current,
    activeItem: selection.activeItem,
    treeItems: selection.treeItems,
    focusedPane: state.focusedPane,
    setFocusedPane: state.setFocusedPane,
    setSelected: state.setSelected,
    ...actions,
  })
  return renderDashboardLayout({
    props,
    state,
    theme: dashboardTheme(props.context),
    syntaxStyle: dashboardSyntax(props.context, renderer),
    selection,
    views,
    timeline,
  })
}

/** Reload entry point; a periodic poll skips while another load is in flight. */
type DashboardReload = (options?: { poll?: boolean }) => Promise<void>

/**
 * Build the dashboard reload: every explicit reload runs (so one issued right
 * after a run or stop action observes that mutation), results publish in call
 * order (an older load finishing late never replaces a newer snapshot), nothing
 * publishes after disposal, and the selection follows its row's identity. The
 * returned promise always fulfills: a load failure is published as the header
 * error through `state.setError`, so callers need no refresh-failure handling.
 */
function dashboardReloader(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  selection: DashboardSelection
  timeline: DashboardTimelineNavigation
}): DashboardReload {
  const { props, state } = options
  let issued = 0
  let published = 0
  let inFlight = 0
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const current = (generation: number): boolean => !disposed && generation > published
  return async ({ poll = false } = {}) => {
    if (poll && inFlight > 0) {
      return
    }
    const generation = ++issued
    inFlight++
    try {
      const plans = await loadDashboardPlans(props.root)
      if (!current(generation)) {
        return
      }
      published = generation
      publishDashboardPlans({ ...options, plans })
      state.setError("")
    } catch (cause) {
      if (!current(generation)) {
        return
      }
      published = generation
      state.setError(errorMessage(cause))
    } finally {
      inFlight--
      if (!disposed) {
        state.setLoading(false)
      }
    }
  }
}

/**
 * Replace the plan snapshot while keeping the user's selection on the same
 * plan and row. A row that disappeared falls back to its plan's row; when the
 * plan itself is gone the index is only clamped and detail-pane state is reset,
 * so a later run action can never target a plan the user did not select.
 */
function publishDashboardPlans(options: {
  plans: DashboardPlan[]
  state: DashboardSignals
  selection: DashboardSelection
  timeline: DashboardTimelineNavigation
}): void {
  const { plans, state, selection, timeline } = options
  const previous = treeSelectionKey(state.plans(), selection.treeItems(), state.selected())
  const timelineItem = timeline.selectedItem()
  state.setPlans(plans)
  const items = selection.treeItems()
  const relocated = previous && relocateTreeSelection(state.plans(), items, previous)
  if (relocated?.exact) {
    state.setSelected(relocated.index)
    timeline.restore(timelineItem)
    return
  }
  state.setSelected(relocated?.index ?? Math.min(state.selected(), Math.max(0, items.length - 1)))
  if (previous) {
    state.setTimelineFile(undefined)
    state.setTimelineSelected(0)
    state.setFocusedPane("plans")
  }
}

function dashboardActions(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  selection: DashboardSelection
  reload: DashboardReload
}) {
  const { props, state, selection, reload } = options
  return {
    reload,
    expandSelected: () => expandDashboardSelection({ item: selection.activeItem(), state }),
    collapseSelected: () =>
      collapseDashboardSelection({
        item: selection.activeItem(),
        state,
        treeItems: selection.treeItems(),
        onClose: props.onClose,
      }),
    startOrResume: (plan: DashboardPlan) => startDashboardRun({ props, plan, reload }),
    stop: (plan: DashboardPlan) => requestDashboardStop({ props, plan, reload }),
  }
}

function renderDashboardLayout(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  theme: DashboardTheme
  syntaxStyle: SyntaxStyle
  selection: DashboardSelection
  views: () => PlanTimeline[]
  timeline: DashboardTimelineNavigation
}) {
  const { props, state, theme, syntaxStyle, selection, views } = options
  return (
    <DashboardLayout
      options={{
        props,
        theme,
        syntaxStyle,
        plans: state.plans,
        treeItems: selection.treeItems,
        expanded: state.expanded,
        branches: state.branches,
        timeline: options.timeline,
        collapsedWorkstreams: state.collapsedWorkstreams,
        views,
        activeItem: selection.activeItem,
        selected: state.selected,
        focusedPane: state.focusedPane,
        setSelected: state.setSelected,
        sidebarLabelLimit: () => dashboardLabelLimit(props.panelWidth),
        detail: createDashboardDetail({
          current: selection.current,
          currentFile: selection.currentFile,
          activeItem: selection.activeItem,
          loading: state.loading,
          error: state.error,
          views,
        }),
        error: state.error,
        current: selection.current,
        currentFile: selection.currentFile,
      }}
    />
  )
}

function createDashboardSignals() {
  // Polls usually return an unchanged snapshot; keep the old array so views are not rebuilt.
  const [plans, setPlans] = createSignal<DashboardPlan[]>([], { equals: sameDashboardPlans })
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

/** Allocate syntax styling on the renderer's runtime and destroy it with the component's owner. */
function dashboardSyntax(context: TuiContext, renderer: CliRenderer): SyntaxStyle {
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
}

/** Start polling when mounted and clear the interval on component teardown. */
function refreshDashboardPeriodically(reload: DashboardReload): void {
  onMount(() => {
    ignoreRejection(reload())
    const timer = setInterval(
      () => ignoreRejection(reload({ poll: true })),
      DASHBOARD_REFRESH_INTERVAL_MS,
    )
    onCleanup(() => clearInterval(timer))
  })
}

function dashboardSelection(options: {
  plans: () => DashboardPlan[]
  expanded: () => string[]
  branches: () => string[]
  views: () => PlanTimeline[]
  selected: () => number
}) {
  const { plans, expanded, selected } = options
  const treeItems = createMemo(() =>
    flattenTree({
      plans: plans(),
      expanded: expanded(),
      branches: options.branches(),
      views: options.views(),
    }),
  )
  const activeItem = (): TreeItem | undefined => treeItems()[selected()]
  const current = (): DashboardPlan | undefined => {
    const item = activeItem()
    return item ? plans()[item.planIndex] : undefined
  }
  const currentFile = () => {
    const item = activeItem()
    return item?.kind === "file" || item?.kind === "task"
      ? plans()[item.planIndex]?.files[item.fileIndex]
      : undefined
  }
  return { treeItems, activeItem, current, currentFile }
}

function expandDashboardSelection(options: {
  item: TreeItem | undefined
  state: DashboardSignals
}): void {
  const { item, state } = options
  const plan = item && item.kind !== "file" ? state.plans()[item.planIndex] : undefined
  if (!(item && plan)) {
    return
  }
  const owner = planIdentity(plan)
  const key = treeBranchKey(owner, item)
  if (key) {
    state.setBranches((keys) => (keys.includes(key) ? keys : [...keys, key]))
  } else if (item.kind === "plan" && !state.expanded().includes(owner)) {
    state.setExpanded((items) => [...items, owner])
  }
}

function collapseDashboardSelection(options: {
  item: TreeItem | undefined
  state: DashboardSignals
  treeItems: TreeItem[]
  onClose: () => void
}): void {
  const { item, state, treeItems, onClose } = options
  if (!item) {
    onClose()
    return
  }
  const plan = state.plans()[item.planIndex]
  if (!plan) return
  const owner = planIdentity(plan)
  if (item.kind === "plan") {
    if (state.expanded().includes(owner)) {
      state.setExpanded((keys) => keys.filter((entry) => entry !== owner))
    } else {
      onClose()
    }
    return
  }
  const key = treeBranchKey(owner, item)
  if (key && state.branches().includes(key)) {
    state.setBranches((keys) => keys.filter((entry) => entry !== key))
    return
  }
  const parentIndex = treeParentIndex(treeItems, item)
  if (parentIndex >= 0) state.setSelected(parentIndex)
  if (item.kind === "task") {
    const parent = treeItems[parentIndex]
    const parentKey = parent && treeBranchKey(owner, parent)
    state.setBranches((keys) => keys.filter((entry) => entry !== parentKey))
  }
  if (item.kind === "file") {
    state.setExpanded((keys) => keys.filter((entry) => entry !== owner))
  }
}

function dashboardDetail(options: {
  plan: DashboardPlan | undefined
  file: DashboardPlan["files"][number] | undefined
  loading: boolean
  error: string
  item: TreeItem | undefined
  view: PlanTimeline | undefined
}): string {
  const { plan, file, loading, error } = options
  if (!plan) {
    return loading
      ? "Loading Makina plans…"
      : error || "No plans found. Use /makina-plan to draft a proposal."
  }
  if (file) {
    return fileMarkdown(file)
  }
  if (options.item?.kind === "timeline") {
    return "# Timeline"
  }
  if (options.item?.kind === "tasks" || options.item?.kind === "workstream") {
    return taskBranchDetail(options.item, options.view)
  }
  return [
    `# ${plan.title}`,
    `**Plan:** ${plan.slug}`,
    plan.planningBranch ? `**Planning branch:** ${plan.planningBranch}` : "",
    plan.planningBranch ? `**Approve:** /makina-plan-approve ${plan.planningBranch}` : "",
    `**Status:** ${plan.status}`,
    `**Execution:** ${executionLabel(plan)}`,
    `**Progress:** ${plan.progress}`,
    plan.outcome === "—" ? "" : `**Outcome:** ${plan.outcome}`,
    plan.readError ? `**Unreadable:** ${plan.readError}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}

function taskBranchDetail(item: TreeItem, view?: PlanTimeline): string {
  const groups =
    item.kind === "workstream"
      ? [view?.groups[item.groupIndex]].filter((group) => group !== undefined)
      : (view?.groups ?? [])
  return [
    "# Tasks",
    ...groups.flatMap((group) => [
      `## ${group.label}`,
      ...group.rows.map(({ task }) => `- ${dashboardTaskStatus(task)} · ${taskTitleLabel(task)}`),
    ]),
  ].join("\n\n")
}

function createDashboardDetail(options: {
  current: () => DashboardPlan | undefined
  currentFile: () => DashboardPlan["files"][number] | undefined
  activeItem: () => TreeItem | undefined
  loading: () => boolean
  error: () => string
  views: () => PlanTimeline[]
}): () => string {
  return () =>
    dashboardDetail({
      plan: options.current(),
      file: options.currentFile(),
      item: options.activeItem(),
      loading: options.loading(),
      error: options.error(),
      view: options.views()[options.activeItem()?.planIndex ?? -1],
    })
}

/** Reactive accessors and presentation resources shared across dashboard panes. */
interface DashboardLayoutOptions {
  props: MakinaDashboardProps
  theme: DashboardTheme
  syntaxStyle: SyntaxStyle
  plans: () => DashboardPlan[]
  treeItems: () => TreeItem[]
  expanded: () => string[]
  branches: () => string[]
  timeline: DashboardTimelineNavigation
  collapsedWorkstreams: () => string[]
  views: () => PlanTimeline[]
  activeItem: () => TreeItem | undefined
  selected: () => number
  focusedPane: () => "plans" | "details"
  setSelected: (value: number | ((previous: number) => number)) => unknown
  sidebarLabelLimit: () => number
  detail: () => string
  /** The latest reload failure, cleared by the next successful reload. */
  error: () => string
  current: () => DashboardPlan | undefined
  currentFile: () => DashboardPlan["files"][number] | undefined
}

function DashboardLayout({ options }: { options: DashboardLayoutOptions }) {
  const { theme } = options
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.background}>
      <DashboardHeader options={options} />
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <DashboardPlanTree options={options} />
        <DashboardDetailPane options={options} />
      </box>
      <DashboardFooter theme={theme} />
    </box>
  )
}

/**
 * Header naming the root and plan count. A failed reload is flagged here while
 * a plan is selected, so a stale snapshot never reads as current; with no plan
 * selected the detail pane already shows the failure instead.
 */
function DashboardHeader({ options }: { options: DashboardLayoutOptions }) {
  const { props, theme, plans } = options
  const refreshError = () => (options.current() ? options.error() : "")
  return (
    <box flexDirection="row" paddingX={1} height={1}>
      <text fg={theme.accent}>Makina</text>
      <text fg={theme.muted} truncate={true}>
        {`  ${props.context.ui.format.path(props.root)}  ·  ${planCount(plans().length)}`}
      </text>
      <Show when={refreshError()}>
        {(error) => (
          <text fg={theme.error} flexShrink={0}>
            {` · refresh failed: ${truncateReason(error())}`}
          </text>
        )}
      </Show>
    </box>
  )
}

function DashboardPlanTree({ options }: { options: DashboardLayoutOptions }) {
  const { plans, treeItems, expanded, selected, setSelected, sidebarLabelLimit, theme } = options
  return (
    <box
      id={DASHBOARD_SIDEBAR_ID}
      width={dashboardSidebarWidth(options.props.panelWidth)}
      flexShrink={0}
      backgroundColor={theme.raised}
    >
      <select
        height="100%"
        options={dashboardTreeOptions({
          items: treeItems(),
          plans: plans(),
          expanded: expanded(),
          branches: options.branches(),
          views: options.views(),
          labelLimit: sidebarLabelLimit,
        })}
        focused={false}
        selectedIndex={selected()}
        backgroundColor={theme.raised}
        textColor={theme.muted}
        selectedBackgroundColor={theme.selected}
        selectedTextColor={theme.fg}
        descriptionColor={theme.muted}
        showDescription={true}
        showScrollIndicator={true}
        wrapSelection={true}
        onChange={(index: number) => setSelected(index)}
      />
    </box>
  )
}

/** One selectable sidebar row presentation produced from the flattened tree. */
interface DashboardTreeOption {
  name: string
  description: string
}

function dashboardTreeOptions(options: {
  items: TreeItem[]
  plans: DashboardPlan[]
  expanded: string[]
  branches: string[]
  views: PlanTimeline[]
  labelLimit: () => number
}): DashboardTreeOption[] {
  const { items, plans, expanded, labelLimit } = options
  return items.map((item) => {
    const limit = labelLimit()
    const taskOption = taskTreeOption({
      item,
      plan: plans[item.planIndex]!,
      view: options.views[item.planIndex],
      branches: options.branches,
      limit,
    })
    if (taskOption) return taskOption
    if (item.kind === "timeline") {
      const owner = plans[item.planIndex]!
      return {
        name: truncateLabel(`${TIMELINE_ROW_INDENT}${TIMELINE_ROW_NAME}`, limit),
        description: taskCountWithGated(owner.tasks),
      }
    }
    if (item.kind === "file") {
      return fileTreeOption(plans[item.planIndex], item.fileIndex, limit)
    }
    const plan = plans[item.planIndex]!
    return planTreeOption(plan, expanded.includes(planIdentity(plan)), limit)
  })
}

function fileTreeOption(
  plan: DashboardPlan | undefined,
  fileIndex: number,
  labelLimit: number,
): DashboardTreeOption {
  const file = plan?.files[fileIndex]
  return {
    name: truncateLabel(`  ${file?.path ?? "unknown file"}`, labelLimit),
    description: "Plan document",
  }
}

function planTreeOption(
  plan: DashboardPlan,
  expanded: boolean,
  labelLimit: number,
): DashboardTreeOption {
  const marker = treeMarker(expanded)
  return {
    name: truncateLabel(`${marker} ${plan.slug}${planEntrySuffix(plan)}`, labelLimit),
    description: truncateLabel(
      `${plan.status} · ${plan.planningBranch ?? executionLabel(plan)}`,
      labelLimit,
    ),
  }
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
  if (!plan.staged) {
    return ""
  }
  return plan.planningBranch ? PLAN_ENTRY_PENDING_SUFFIX : PLAN_ENTRY_DRAFT_SUFFIX
}

function DashboardDetailPane({ options }: { options: DashboardLayoutOptions }) {
  const { theme, syntaxStyle, focusedPane, detail } = options
  let scroll: ScrollBoxRenderable | undefined
  useTimelineSelection(options, () => scroll)
  return (
    <scrollbox
      ref={(node: ScrollBoxRenderable) => {
        scroll = node
      }}
      id={DASHBOARD_DETAIL_ID}
      flexGrow={1}
      focused={focusedPane() === "details" && !options.timeline.browsing()}
      stickyStart="top"
      paddingLeft={2}
      paddingRight={1}
    >
      <markdown
        content={options.timeline.fileDetail() ?? detail()}
        syntaxStyle={syntaxStyle}
        fg={theme.fg}
        width="100%"
      />
      <Show when={options.activeItem()?.kind === "plan" && options.current()}>
        {(plan) => (
          <markdown
            content={`## Scope\n${plan().scope.trim() || "No PLAN.md available."}`}
            syntaxStyle={syntaxStyle}
            fg={theme.fg}
            width="100%"
          />
        )}
      </Show>
      <Show when={options.activeItem()?.kind === "timeline" && !options.timeline.fileDetail()}>
        <DashboardTimeline
          view={() => options.views()[options.activeItem()!.planIndex]!}
          collapsed={workstreamCollapsed(options.collapsedWorkstreams, () =>
            planIdentity(options.current()!),
          )}
          theme={theme}
          selected={options.timeline.isSelected}
        />
      </Show>
    </scrollbox>
  )
}

function useTimelineSelection(
  options: DashboardLayoutOptions,
  scroll: () => ScrollBoxRenderable | undefined,
): void {
  const renderer = useRenderer()
  let pending = false
  createEffect(() => {
    options.timeline.selected()
    pending = options.focusedPane() === "details" && options.timeline.browsing()
  })
  const reveal = () => {
    if (!pending) return
    pending = false
    // Newly mounted timeline rows need a completed layout before their y positions are usable.
    revealTimelineSelection(scroll())
  }
  renderer.on("frame", reveal)
  onCleanup(() => renderer.off("frame", reveal))
}

function revealTimelineSelection(scroll?: ScrollBoxRenderable): void {
  const row = scroll?.findDescendantById(DASHBOARD_TIMELINE_SELECTED_ID)
  if (!(scroll && row)) return
  const offset = row.y - scroll.viewport.y
  if (offset < 0) scroll.scrollBy(offset)
  else if (offset >= scroll.viewport.height) scroll.scrollBy(offset - scroll.viewport.height + 1)
}

function planCount(count: number): string {
  return `${count} ${count === 1 ? "plan" : "plans"}`
}

function timelineGroupHeader(group: PlanTimeline["groups"][number], collapsed: boolean): string {
  const marker = treeMarker(!collapsed)
  return `${marker} ${group.label} · ${taskCountWithGated(group.rows.map((row) => row.task))}`
}

function DashboardTimeline(props: {
  view: () => PlanTimeline
  collapsed: (key: string) => boolean
  theme: DashboardTheme
  selected: (groupKey: string, row?: PlanWaveRow) => boolean
}) {
  const view = props.view
  const colors: Record<WaveStatus, RGBA | string> = {
    todo: props.theme.muted,
    in_progress: props.theme.accent,
    in_review: props.theme.info,
    done: props.theme.success,
    failed: props.theme.error,
    unknown: props.theme.warning,
  }
  const spanFg = (fg: RGBA | string) => ({ fg })
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={view().groups.length === 0}>
        <text fg={props.theme.fg}>No task packets found.</text>
      </Show>
      <Show when={view().subtitle}>
        <text fg={props.theme.muted}>{view().subtitle}</text>
      </Show>
      <Show when={view().header}>
        <text fg={props.theme.muted}>{" ".repeat(TASK_STATUS_WIDTH) + view().header}</text>
      </Show>
      <For each={view().groups}>
        {(group) => (
          <>
            <Show when={view().grouped}>
              <text
                id={props.selected(group.key) ? DASHBOARD_TIMELINE_SELECTED_ID : undefined}
                fg={props.theme.accent}
                bg={props.selected(group.key) ? props.theme.selected : undefined}
              >
                {timelineGroupHeader(group, props.collapsed(group.key))}
              </text>
            </Show>
            <Show when={!(view().grouped && props.collapsed(group.key))}>
              <For each={group.rows.filter((row) => row.reasons.length === 0)}>
                {(row) => (
                  <Show
                    when={view().mode === "chart"}
                    fallback={
                      <text
                        id={
                          props.selected(group.key, row)
                            ? DASHBOARD_TIMELINE_SELECTED_ID
                            : undefined
                        }
                        fg={colors[row.task.status]}
                        bg={props.selected(group.key, row) ? props.theme.selected : undefined}
                      >
                        {row.line}
                      </text>
                    }
                  >
                    <text
                      id={
                        props.selected(group.key, row) ? DASHBOARD_TIMELINE_SELECTED_ID : undefined
                      }
                      bg={props.selected(group.key, row) ? props.theme.selected : undefined}
                    >
                      <span {...spanFg(colors[row.task.status])}>{chartTaskStatus(row.task)}</span>
                      <span {...spanFg(props.theme.fg)}>{row.label}</span>
                      {/* Alignment after the label is measured in display columns, not code units. */}
                      <span {...spanFg(colors[row.task.status])}>{chartBarTail(row)}</span>
                    </text>
                  </Show>
                )}
              </For>
              <Show when={group.rows.some((row) => row.reasons.length > 0)}>
                <text fg={props.theme.warning}>Unresolved</text>
                <For each={group.rows.filter((row) => row.reasons.length > 0)}>
                  {(row) => (
                    <text
                      id={
                        props.selected(group.key, row) ? DASHBOARD_TIMELINE_SELECTED_ID : undefined
                      }
                      fg={props.theme.warning}
                      bg={props.selected(group.key, row) ? props.theme.selected : undefined}
                    >
                      {row.line}
                    </text>
                  )}
                </For>
              </Show>
            </Show>
          </>
        )}
      </For>
    </box>
  )
}

function DashboardFooter({ theme }: { theme: DashboardTheme }) {
  return (
    <box height={1} paddingX={1}>
      <text fg={theme.muted}>{DASHBOARD_FOOTER_HINT}</text>
    </box>
  )
}

/** Live selection and lifecycle actions consumed by dashboard key bindings. */
interface DashboardKeyOptions {
  timeline: DashboardTimelineNavigation
  context: TuiContext
  props: MakinaDashboardProps
  current: () => DashboardPlan | undefined
  activeItem: () => TreeItem | undefined
  treeItems: () => TreeItem[]
  reload: DashboardReload
  startOrResume: (plan: DashboardPlan) => Promise<void>
  stop: (plan: DashboardPlan) => Promise<void>
  expandSelected: () => void
  collapseSelected: () => void
  focusedPane: () => "plans" | "details"
  setFocusedPane: (
    value: "plans" | "details" | ((previous: "plans" | "details") => "plans" | "details"),
  ) => unknown
  setSelected: (value: number | ((previous: number) => number)) => unknown
}

function registerDashboardKeys(options: DashboardKeyOptions): void {
  const { context } = options
  // Base mode (no `mode`): plain-key bindings go quiet while a host dialog pushes
  // its modal mode, so keys typed into a confirm never reach the dashboard.
  context.keymap.layer(() => ({
    commands: [...dashboardRunCommands(options), ...dashboardNavigationCommands(options)],
  }))
}

function dashboardRunCommands(options: DashboardKeyOptions) {
  const { current, reload, startOrResume, stop } = options
  return [
    {
      id: "makina.dashboard.refresh",
      title: "Refresh Makina dashboard",
      bind: "r",
      run: () => ignoreRejection(reload()),
    },
    {
      id: "makina.dashboard.run",
      title: "Run or resume selected plan",
      bind: "i",
      enabled: () => current() !== undefined,
      run: () => {
        const plan = current()
        if (plan) ignoreRejection(startOrResume(plan))
      },
    },
    {
      id: "makina.dashboard.stop",
      title: "Stop selected run immediately",
      bind: "s",
      enabled: () => canRequestStop(current()),
      run: () => {
        const plan = current()
        if (plan) ignoreRejection(stop(plan))
      },
    },
  ]
}

function navigateDashboardRight(options: DashboardKeyOptions): void {
  if (options.focusedPane() === "details") {
    if (options.timeline.browsing()) options.timeline.right()
    return
  }
  if (options.activeItem()?.kind === "timeline") options.timeline.enter()
  else if (options.activeItem()?.kind === "file" || options.activeItem()?.kind === "task")
    options.setFocusedPane("details")
  else options.expandSelected()
}

function moveDashboardSelection(options: DashboardKeyOptions, delta: number): void {
  if (options.focusedPane() === "details") options.timeline.move(delta)
  else {
    options.timeline.clearFile()
    options.setSelected(
      (index) => (index + delta + options.treeItems().length) % options.treeItems().length,
    )
  }
}

function dashboardNavigationCommands(options: DashboardKeyOptions) {
  const { props, activeItem, treeItems, collapseSelected } = options
  const { focusedPane, setFocusedPane } = options
  return [
    {
      id: "makina.dashboard.pane",
      title: "Switch dashboard pane",
      bind: "tab",
      run: () => {
        if (focusedPane() === "plans" && activeItem()?.kind === "timeline") options.timeline.enter()
        else setFocusedPane((value) => (value === "plans" ? "details" : "plans"))
      },
    },
    {
      id: "makina.dashboard.plan.previous",
      title: "Previous dashboard row",
      bind: "up",
      enabled: () =>
        treeItems().length > 0 && (focusedPane() === "plans" || options.timeline.browsing()),
      run: () => moveDashboardSelection(options, -1),
    },
    {
      id: "makina.dashboard.plan.next",
      title: "Next dashboard row",
      bind: "down",
      enabled: () =>
        treeItems().length > 0 && (focusedPane() === "plans" || options.timeline.browsing()),
      run: () => moveDashboardSelection(options, 1),
    },
    {
      id: "makina.dashboard.tree.expand.right",
      title: "Expand or open selected dashboard row",
      bind: "right",
      enabled: () => activeItem() !== undefined,
      run: () => navigateDashboardRight(options),
    },
    {
      id: "makina.dashboard.tree.expand.enter",
      title: "Expand or open selected dashboard row",
      bind: "enter",
      enabled: () => activeItem() !== undefined,
      run: () => navigateDashboardRight(options),
    },
    {
      id: "makina.dashboard.tree.collapse",
      title: "Collapse, return, or close dashboard",
      bind: "left",
      run: () => {
        if (focusedPane() === "plans") collapseSelected()
        else if (activeItem()?.kind === "timeline") options.timeline.left()
        else setFocusedPane("plans")
      },
    },
    {
      id: "makina.dashboard.close.escape",
      title: "Close Makina dashboard",
      bind: "escape",
      run: props.onClose,
    },
    {
      id: "makina.dashboard.close.q",
      title: "Close Makina dashboard",
      bind: "q",
      run: props.onClose,
    },
  ]
}

/**
 * How long a sent run request stays deduplicated while the dashboard cannot
 * yet observe it: the queued `/makina-implement` must still reach a model turn
 * that calls `makina_implement` and takes the run lock. Two minutes covers a
 * queued turn behind an active one without blocking a genuine retry for long.
 */
export const RUN_ADMISSION_GRACE_MS = 120_000

/** The checkpoint identity a run request was sent against, to tell a new checkpoint from it. */
interface CheckpointIdentity {
  sessionId?: string
  startedAt: number
  updatedAt: number
}

/**
 * A run request being admitted. `sessionId` is the session the command was
 * sent to (absent while the request itself is still in flight, which never
 * expires), `baseline` is the checkpoint the plan already had when the command
 * was sent (absent for a plan without one), and `expiresAt` ends the
 * deduplication window.
 */
interface RunAdmission {
  sessionId?: string
  baseline?: CheckpointIdentity
  expiresAt: number
}

function checkpointIdentity(plan: DashboardPlan): CheckpointIdentity | undefined {
  const checkpoint = plan.checkpoint
  return checkpoint
    ? {
        sessionId: checkpoint.invokingSessionID,
        startedAt: checkpoint.startedAt,
        updatedAt: checkpoint.updatedAt,
      }
    : undefined
}

/** Run requests being admitted, keyed by checkout root and slug. */
const runAdmissions = new Map<string, RunAdmission>()

/**
 * Whether the dashboard now shows the run that `admission` requested: live
 * execution, or a checkpoint naming the request's session that differs from
 * the one the plan had when the request was sent. A resumed plan's existing
 * checkpoint already names the reused session, so it never counts by itself.
 */
function admissionObserved(plan: DashboardPlan, admission: RunAdmission): boolean {
  if (executionMayBeLive(plan.execution)) {
    return true
  }
  const current = checkpointIdentity(plan)
  if (
    admission.sessionId === undefined ||
    current === undefined ||
    current.sessionId !== admission.sessionId
  ) {
    return false
  }
  const baseline = admission.baseline
  return (
    baseline === undefined ||
    baseline.sessionId !== current.sessionId ||
    baseline.startedAt !== current.startedAt ||
    baseline.updatedAt !== current.updatedAt
  )
}

/**
 * Request a run for `plan` unless it is refused (a proposal, a possibly live
 * run or a landed plan). Each checkout and slug admits one request at a time:
 * a press while a request is in flight, or within RUN_ADMISSION_GRACE_MS after
 * its command was sent and before the plan shows the run (live execution or a
 * new checkpoint naming the request's session), is reported but creates no
 * duplicate run session or model turn. A failed request releases the guard
 * at once; a press after the window expires reuses the recorded session when
 * the host still has it.
 */
async function startDashboardRun(options: {
  props: MakinaDashboardProps
  plan: DashboardPlan
  reload: () => Promise<void>
}): Promise<void> {
  const { props, plan } = options
  const key = JSON.stringify([props.root, plan.slug])
  const admission = runAdmissions.get(key)
  if (admission && admissionObserved(plan, admission)) {
    runAdmissions.delete(key)
  }
  const refusal = runRefusal(plan)
  if (refusal) {
    props.context.ui.toast.show({ ...refusal, variant: "info" })
    return
  }
  const pending = runAdmissions.get(key)
  if (pending && Date.now() < pending.expiresAt) {
    props.context.ui.toast.show({
      title: "Makina run already requested",
      message: `${plan.slug}: a run request is already being admitted; the dashboard updates when the run starts.`,
      variant: "info",
    })
    return
  }
  const baseline = checkpointIdentity(plan)
  runAdmissions.set(key, { expiresAt: Number.POSITIVE_INFINITY })
  const sessionId = await requestDashboardRun(options, pending?.sessionId)
  if (sessionId) {
    runAdmissions.set(key, {
      sessionId,
      baseline,
      expiresAt: Date.now() + RUN_ADMISSION_GRACE_MS,
    })
  } else {
    runAdmissions.delete(key)
  }
}

/**
 * Send `/makina-implement` for `plan` and return the session it was sent to,
 * or undefined when no command was sent (no model, or the host refused). A
 * failure after the command was sent is reported without disowning the sent
 * request, so the admission guard stays in place.
 */
async function requestDashboardRun(
  options: {
    props: MakinaDashboardProps
    plan: DashboardPlan
    reload: () => Promise<void>
  },
  previousSessionId: string | undefined,
): Promise<string | undefined> {
  const { props, plan, reload } = options
  let sent: string | undefined
  try {
    const sessionId = await runSessionId(props, plan, previousSessionId)
    if (!sessionId) {
      return undefined
    }
    const delivery = props.context.data.session.status(sessionId) === "running" ? "queue" : "steer"
    await props.context.client.session.command({
      sessionID: sessionId,
      name: "makina-implement",
      text: plan.slug,
      delivery,
    })
    sent = sessionId
    if (props.context.ui.tabs.enabled()) {
      props.context.ui.tabs.focus(sessionId)
    }
    props.context.ui.toast.show({
      title: "Makina run requested",
      message: `${delivery === "queue" ? "Queued" : "Sent"} /makina-implement ${plan.slug} in its session; the run's report confirms admission and the dashboard updates as checkpoints change.`,
      variant: "info",
    })
    await reload()
  } catch (cause) {
    props.context.ui.toast.show({
      title: sent ? "Makina run requested; follow-up UI failed" : "Could not start Makina run",
      message: errorMessage(cause),
      variant: "error",
    })
  }
  return sent
}

/** A stop marker is useful while a run is live or its lock owner cannot be verified. */
function canRequestStop(plan: DashboardPlan | undefined): boolean {
  return plan?.execution === "running" || plan?.execution === "lock unverified"
}

/** Why `plan` cannot be run from the dashboard, or undefined when a run may be requested. */
function runRefusal(plan: DashboardPlan): { title?: string; message: string } | undefined {
  if (plan.staged) {
    return { title: "Proposal not runnable", message: proposalRefusal(plan) }
  }
  if (plan.execution === "lock unverified") {
    return {
      title: "Run lock unverified",
      message: `${plan.slug} cannot start: ${truncateReason(plan.lockError ?? "lock owner could not be verified")}`,
    }
  }
  if (plan.execution === "stop requested") {
    return { message: `${plan.slug} is stopping; wait for the stop to finish.` }
  }
  if (executionMayBeLive(plan.execution)) {
    return { message: `${plan.slug} is already running.` }
  }
  if (plan.execution === "complete") {
    return { title: "Nothing to run", message: `${plan.slug} has already landed.` }
  }
  return undefined
}

/** Name the exact approval command for a proposal, or why an invalid record cannot run. */
function proposalRefusal(plan: DashboardPlan): string {
  if (plan.planningBranch) {
    return `Pending approval: run /makina-plan-approve ${plan.planningBranch}`
  }
  if (plan.checkpointError) {
    return `Not runnable: ${truncateReason(plan.checkpointError)}`
  }
  return `Legacy draft pending approval: run /makina-plan-approve legacy/${plan.slug}`
}

/**
 * Resume the checkpoint's available session, else the session an earlier
 * unobserved request was sent to, or create a child pinned to the selected
 * model.
 */
async function runSessionId(
  props: MakinaDashboardProps,
  plan: DashboardPlan,
  previousSessionId: string | undefined,
): Promise<string | undefined> {
  for (const id of [plan.checkpoint?.invokingSessionID, previousSessionId]) {
    if (id && props.context.data.session.get(id)) {
      return id
    }
  }
  const model = selectedModelRef(props.context)
  if (!model) {
    showModelRequiredToast(
      props.context,
      "Makina refuses to create a run session without a selected model — the run session is where the factory's turns evolve, and a model-less session runs on an arbitrary catalog default.",
    )
    return undefined
  }
  const created = await props.context.client.session.create({
    parentID: props.sessionID,
    title: `[makina] run ${plan.slug}`,
    location: { directory: props.root },
    model,
  })
  return created.id
}

async function requestDashboardStop(options: {
  props: MakinaDashboardProps
  plan: DashboardPlan
  reload: DashboardReload
}): Promise<void> {
  const { props, plan, reload } = options
  if (!canRequestStop(plan)) {
    return
  }
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Stop ${plan.slug}?`,
    message:
      "Makina interrupts active role turns and gates through the host, preserves landed work, then stops.",
    label: { confirm: "Stop immediately", cancel: "Keep running" },
  })
  if (!confirmed) {
    return
  }
  try {
    await requestStop(props.root, plan.slug, "dashboard")
  } catch (cause) {
    // Like /makina-stop, only a re-probe proving the run is gone turns a failed
    // request into "already finished"; an indeterminate probe never hides it.
    if (await runLockIsLive(props.root, plan.slug).catch(() => true)) {
      props.context.ui.toast.show({
        title: "Could not request stop",
        message: errorMessage(cause),
        variant: "error",
      })
      return
    }
    props.context.ui.toast.show({
      title: "Nothing to stop",
      message: `${plan.slug} already finished; nothing to stop.`,
      variant: "info",
    })
    await reload()
    return
  }
  props.context.ui.toast.show({
    title: "Stop requested",
    message: `${plan.slug} interrupts active role turns and gates, then stops.`,
    variant: "info",
  })
  await reload()
}

/**
 * Mount the dashboard at the checkout root that owns `.makina` state. Dashboard
 * sessions are created at that root; only the fallback location (no session
 * found) is resolved, keeping a non-repository directory as-is.
 */
function DashboardPanel(props: Omit<MakinaDashboardProps, "root">) {
  const sessionDirectory = () => props.context.data.session.get(props.sessionID)?.location.directory
  const [fallbackRoot] = createResource(
    () =>
      sessionDirectory() === undefined ? invokingLocation(props.context).directory : undefined,
    (directory) => checkoutRoot(directory).catch(() => directory),
  )
  const root = () => sessionDirectory() ?? fallbackRoot()
  return (
    <Show when={root()}>
      {(value) => (
        <MakinaDashboard
          root={value()}
          sessionID={props.sessionID}
          panelWidth={props.panelWidth}
          onClose={props.onClose}
          context={props.context}
        />
      )}
    </Show>
  )
}

/** Register the dashboard panel and command; return panel-slot cleanup, not session deletion. */
export function registerMakinaDashboard(context: TuiContext): () => void {
  const panelName = "makina-dashboard"
  const [dashboardSessions, saveDashboardSessions] = context.storage.store<{
    byRoot: Record<string, string>
  }>("makina.dashboard.sessions.v1", {
    initial: { byRoot: {} },
  })
  const unregister = context.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === panelName}>
        <DashboardPanel
          sessionID={panel.sessionID}
          panelWidth={panel.width}
          onClose={() => {
            panel.close()
            if (context.ui.tabs.enabled()) {
              context.ui.tabs.close(panel.sessionID)
            }
          }}
          context={context}
        />
      </Show>
    ),
  })
  registerMakinaCommands(context, [
    {
      id: "makina.dashboard.open",
      title: "Open Makina dashboard",
      slash: "makina",
      failureTitle: "Could not open Makina",
      run: (current) =>
        openDashboardTab(current, panelName, dashboardSessions, saveDashboardSessions),
    },
  ])
  return unregister
}

/** Reuse a repository's tagged dashboard session before creating one and persist its identity. */
async function openDashboardTab(
  context: TuiContext,
  panelName: string,
  dashboardSessions: { byRoot: Record<string, string> },
  saveDashboardSessions: (
    mutation: (draft: { byRoot: Record<string, string> }) => void,
  ) => Promise<void>,
): Promise<void> {
  const invoking = invokingLocation(context)
  const location = { ...invoking, directory: await checkoutRoot(invoking.directory) }
  let session = findActiveDashboardSession(context, location.directory)
  if (!session) {
    session = await findStoredDashboardSession(
      context,
      location.directory,
      dashboardSessions.byRoot[location.directory],
    )
  }
  if (!session) {
    session = await createDashboardSession(context, location)
    if (!session) {
      return
    }
  }
  await saveDashboardSessions((draft) => {
    draft.byRoot[location.directory] = session.id
  })

  if (context.ui.tabs.enabled()) {
    context.ui.tabs.open(session.id)
    context.ui.tabs.focus(session.id)
  } else {
    context.ui.router.navigate({ type: "session", sessionID: session.id })
  }

  showDashboardPanel(context, panelName, session.id)
}

/** Session metadata key that tags the one Makina dashboard session of a directory. */
const DASHBOARD_SESSION_METADATA_KEY = "makina.dashboard"

/** Whether a session is a Makina dashboard session bound to `directory`. */
function isDashboardSession(
  session: { location: { directory: string }; metadata?: Record<string, unknown> } | undefined,
  directory: string,
): boolean {
  return (
    session?.location.directory === directory &&
    session.metadata?.[DASHBOARD_SESSION_METADATA_KEY] === true
  )
}

function findActiveDashboardSession(context: TuiContext, directory: string) {
  return context.data.session
    .list()
    .find((candidate) => !candidate.parentID && isDashboardSession(candidate, directory))
}

async function findStoredDashboardSession(
  context: TuiContext,
  directory: string,
  storedId: string | undefined,
) {
  if (!storedId) {
    return
  }
  const session = await context.client.session.get({ sessionID: storedId }).catch(() => undefined)
  return isDashboardSession(session, directory) ? session : undefined
}

/**
 * Create the tagged dashboard session pinned to the selected model, or refuse
 * without one. A creation failure propagates to the command's own failure
 * toast ("Could not open Makina") rather than being reported twice.
 */
function createDashboardSession(context: TuiContext, location: { directory: string }) {
  const model = selectedModelRef(context)
  if (!model) {
    showModelRequiredToast(
      context,
      "Makina refuses to create a dashboard session without a selected model.",
    )
    return Promise.resolve(undefined)
  }
  return context.client.session.create({
    title: "Makina",
    location,
    metadata: { [DASHBOARD_SESSION_METADATA_KEY]: true },
    model,
  })
}

function showDashboardPanel(context: TuiContext, panelName: string, sessionId: string): void {
  const activePanel = context.ui.panel.current()
  if (activePanel?.name === panelName && activePanel.sessionID === sessionId) {
    return
  }
  if (!context.ui.panel.open(panelName, { presentation: "fullscreen" })) {
    context.ui.toast.show({
      title: "Could not open Makina",
      message: "The session panel is unavailable in this view.",
      variant: "warning",
    })
  }
}
