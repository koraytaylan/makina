import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type CliRenderer, type RGBA, SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { requestStop } from "./checkpoint.ts"
import { type DashboardPlan, loadDashboardPlans } from "./dashboard.ts"
import {
  type TimelineView,
  timelineView,
  truncateLabel,
  type WaveStatus,
} from "./dashboardWaves.ts"
import { errorMessage } from "./errorMessage.ts"
import { isGitRepo, repositoryRoot } from "./git.ts"
import { ignoreRejection } from "./noop.ts"

const SIDEBAR_MAX_WIDTH = 52
const SIDEBAR_MIN_WIDTH = 28
const SIDEBAR_WIDTH_RATIO = 0.34
const SIDEBAR_LABEL_MIN_WIDTH = 12
const SIDEBAR_LABEL_PADDING = 5
const DETAIL_PADDING = 3
const DASHBOARD_REFRESH_INTERVAL_MS = 2000
const TIMELINE_ROW_INDENT = "  "
const TIMELINE_ROW_NAME = "Timeline"
const WORKSTREAM_ROW_INDENT = "    "
const TIMELINE_GROUP_HEADER_TEMPLATE = "{marker} {label} · {count} {taskWord}"
const TIMELINE_GROUP_MARKER_EXPANDED = "▾"
const TIMELINE_GROUP_MARKER_COLLAPSED = "▸"
const DASHBOARD_FOOTER_HINT =
  "↑↓ navigate · →/enter expand/toggle · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close"

/** Selectable plan row pointing into the latest dashboard snapshot. */
interface PlanTreeItem {
  kind: "plan"
  planIndex: number
}
/** Expanded document row pointing into one plan's ordered file list. */
interface FileTreeItem {
  kind: "file"
  planIndex: number
  fileIndex: number
}
type TreeItem = PlanTreeItem | FileTreeItem | TimelineTreeItem | WorkstreamTreeItem

interface TimelineTreeItem {
  kind: "timeline"
  planIndex: number
}

interface WorkstreamTreeItem {
  kind: "workstream"
  planIndex: number
  groupIndex: number
}

function workstreamCollapseKey(slug: string, groupKey: string): string {
  return `${slug}\u0000${groupKey}`
}

function flattenTree(
  plans: DashboardPlan[],
  expanded: string[],
  timelineExpanded: string[],
  views: TimelineView[],
): TreeItem[] {
  return plans.flatMap((plan, planIndex) => [
    { kind: "plan" as const, planIndex },
    ...(expanded.includes(plan.slug)
      ? [
          { kind: "timeline" as const, planIndex },
          ...(views[planIndex]?.grouped && timelineExpanded.includes(plan.slug)
            ? views[planIndex]!.groups.map((_, groupIndex) => ({
                kind: "workstream" as const,
                planIndex,
                groupIndex,
              }))
            : []),
          ...plan.files.map((_, fileIndex) => ({
            kind: "file" as const,
            planIndex,
            fileIndex,
          })),
        ]
      : []),
  ])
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

function executionLabel(plan: DashboardPlan): string {
  const phase = plan.checkpoint?.phase
  if (plan.execution === "running" || plan.execution === "stop requested") {
    const task = Object.entries(plan.checkpoint?.tasks ?? {}).find(
      ([, state]) => state.stage !== "done" && state.stage !== "failed",
    )
    return `${plan.execution}${phase ? ` · ${phase}` : ""}${task ? ` · ${task[0]} (${task[1].stage})` : ""}`
  }
  return plan.execution
}

/**
 * The TUI's selected model as a session-create model ref, or undefined when
 * nothing is selected. Sessions makina creates are pinned to it: a model-less
 * session is resolved by the host to an arbitrary catalog default the user
 * never chose.
 */
function selectedModelRef(
  context: TuiContext,
): { providerID: string; id: string; variant?: string } | undefined {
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

/** Render periodically refreshed plan state with run/resume and confirmed cooperative-stop actions. */
export function MakinaDashboard(props: MakinaDashboardProps) {
  const renderer = useRenderer()
  const state = createDashboardSignals()
  const views = createMemo(() =>
    state.plans().map((plan) => timelineView(plan.tasks, detailContentWidth(props.panelWidth))),
  )
  const selection = dashboardSelection({ ...state, views })
  const { theme, syntaxStyle } = dashboardPresentation(props.context, renderer)
  const reload = dashboardReloader(props, state, selection.treeItems)
  refreshDashboardPeriodically(reload)
  const actions = dashboardActions({ props, state, selection, reload, views })
  setupDashboardKeymap({ props, ...selection, ...actions, ...state })
  return renderDashboardLayout({ props, state, theme, syntaxStyle, selection, views })
}

function dashboardReloader(
  props: MakinaDashboardProps,
  state: ReturnType<typeof createDashboardSignals>,
  treeItems: () => TreeItem[],
): () => Promise<void> {
  return () =>
    reloadDashboard({
      props,
      treeItems,
      setPlans: state.setPlans,
      setSelected: state.setSelected,
      setError: state.setError,
      setLoading: state.setLoading,
    })
}

function dashboardActions(options: {
  props: MakinaDashboardProps
  state: ReturnType<typeof createDashboardSignals>
  selection: ReturnType<typeof dashboardSelection>
  reload: () => Promise<void>
  views: () => TimelineView[]
}) {
  const { props, state, selection, reload, views } = options
  return {
    reload,
    expandSelected: () =>
      expandDashboardSelection({ item: selection.activeItem(), state, views: views() }),
    collapseSelected: () =>
      collapseDashboardSelection({
        item: selection.activeItem(),
        plans: state.plans(),
        expanded: state.expanded(),
        timelineExpanded: state.timelineExpanded(),
        setTimelineExpanded: state.setTimelineExpanded,
        treeItems: selection.treeItems(),
        setSelected: state.setSelected,
        setExpanded: state.setExpanded,
        onClose: props.onClose,
      }),
    startOrResume: (plan: DashboardPlan) => startDashboardRun({ props, plan, reload }),
    stop: (plan: DashboardPlan) => requestDashboardStop({ props, plan, reload }),
  }
}

function renderDashboardLayout(options: {
  props: MakinaDashboardProps
  state: ReturnType<typeof createDashboardSignals>
  theme: DashboardTheme
  syntaxStyle: SyntaxStyle
  selection: ReturnType<typeof dashboardSelection>
  views: () => TimelineView[]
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
        timelineExpanded: state.timelineExpanded,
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
        }),
        current: selection.current,
        currentFile: selection.currentFile,
      }}
    />
  )
}

function createDashboardSignals() {
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [selected, setSelected] = createSignal(0)
  const [expanded, setExpanded] = createSignal<string[]>([])
  const [timelineExpanded, setTimelineExpanded] = createSignal<string[]>([])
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
    timelineExpanded,
    setTimelineExpanded,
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

function dashboardPresentation(
  context: TuiContext,
  renderer: CliRenderer,
): {
  theme: DashboardTheme
  syntaxStyle: SyntaxStyle
} {
  return {
    theme: dashboardTheme(context),
    syntaxStyle: dashboardSyntax(context, renderer),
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
function refreshDashboardPeriodically(reload: () => Promise<void>): void {
  onMount(() => {
    ignoreRejection(reload())
    const timer = setInterval(() => ignoreRejection(reload()), DASHBOARD_REFRESH_INTERVAL_MS)
    onCleanup(() => clearInterval(timer))
  })
}

function dashboardSelection(options: {
  plans: () => DashboardPlan[]
  expanded: () => string[]
  timelineExpanded: () => string[]
  views: () => TimelineView[]
  selected: () => number
}) {
  const { plans, expanded, selected } = options
  const treeItems = (): TreeItem[] =>
    flattenTree(plans(), expanded(), options.timelineExpanded(), options.views())
  const activeItem = (): TreeItem | undefined => treeItems()[selected()]
  const current = (): DashboardPlan | undefined => {
    const item = activeItem()
    return item ? plans()[item.planIndex] : undefined
  }
  const currentFile = () => {
    const item = activeItem()
    return item?.kind === "file" ? plans()[item.planIndex]?.files[item.fileIndex] : undefined
  }
  return { treeItems, activeItem, current, currentFile }
}

function setupDashboardKeymap(
  options: Omit<DashboardKeyOptions, "context"> & { props: MakinaDashboardProps },
): void {
  registerDashboardKeys({ ...options, context: options.props.context })
}

async function reloadDashboard(options: {
  props: MakinaDashboardProps
  treeItems: () => TreeItem[]
  setPlans: (plans: DashboardPlan[]) => unknown
  setSelected: (value: number | ((previous: number) => number)) => unknown
  setError: (message: string) => unknown
  setLoading: (loading: boolean) => unknown
}): Promise<void> {
  const { props, treeItems, setPlans, setSelected, setError, setLoading } = options
  try {
    const plans = await loadDashboardPlans(
      props.root,
      (sessionId) => props.context.data.session.status(sessionId) === "running",
    )
    setPlans(plans)
    setSelected((index) => Math.min(index, Math.max(0, treeItems().length - 1)))
    setError("")
  } catch (cause) {
    setError(errorMessage(cause))
  } finally {
    setLoading(false)
  }
}

function expandDashboardSelection(options: {
  item: TreeItem | undefined
  state: ReturnType<typeof createDashboardSignals>
  views: TimelineView[]
}): void {
  const { item, state, views } = options
  if (!item || item.kind === "file") return
  const slug = state.plans()[item.planIndex]?.slug
  if (!slug) return
  if (item.kind === "workstream") {
    const group = views[item.planIndex]?.groups[item.groupIndex]
    if (!group) return
    const key = workstreamCollapseKey(slug, group.key)
    state.setCollapsedWorkstreams((keys) =>
      keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
    )
    return
  }
  const current = item.kind === "plan" ? state.expanded : state.timelineExpanded
  const update = item.kind === "plan" ? state.setExpanded : state.setTimelineExpanded
  if (!current().includes(slug)) update((items) => [...items, slug])
}

function dashboardSidebarWidth(panelWidth: number): number {
  return Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.floor(panelWidth * SIDEBAR_WIDTH_RATIO)),
  )
}

function dashboardLabelLimit(panelWidth: number): number {
  return Math.max(
    SIDEBAR_LABEL_MIN_WIDTH,
    dashboardSidebarWidth(panelWidth) - SIDEBAR_LABEL_PADDING,
  )
}

function detailContentWidth(panelWidth: number): number {
  return panelWidth - dashboardSidebarWidth(panelWidth) - DETAIL_PADDING
}

function collapseDashboardSelection(options: {
  item: TreeItem | undefined
  plans: DashboardPlan[]
  expanded: string[]
  timelineExpanded: string[]
  setTimelineExpanded: (value: string[] | ((previous: string[]) => string[])) => unknown
  treeItems: TreeItem[]
  setSelected: (value: number | ((previous: number) => number)) => unknown
  setExpanded: (value: string[] | ((previous: string[]) => string[])) => unknown
  onClose: () => void
}): void {
  const { item, plans, expanded, treeItems, setSelected, setExpanded, onClose } = options
  if (!item) {
    onClose()
    return
  }
  const plan = plans[item.planIndex]
  if (!plan) {
    onClose()
    return
  }
  if (item.kind === "timeline" && options.timelineExpanded.includes(plan.slug)) {
    options.setTimelineExpanded((items) => items.filter((slug) => slug !== plan.slug))
    return
  }
  if (item.kind === "timeline" || item.kind === "workstream") {
    const parentKind = item.kind === "workstream" ? "timeline" : "plan"
    const parent = treeItems.findIndex(
      (row) => row.kind === parentKind && row.planIndex === item.planIndex,
    )
    if (parent >= 0) setSelected(parent)
    return
  }
  if (!expanded.includes(plan.slug)) {
    onClose()
    return
  }
  if (item.kind === "file") {
    const parent = treeItems.find((row) => row.kind === "plan" && row.planIndex === item.planIndex)
    if (parent) {
      setSelected(treeItems.indexOf(parent))
    }
  }
  setExpanded((items) => items.filter((slug) => slug !== plan.slug))
}

function dashboardDetail(options: {
  plan: DashboardPlan | undefined
  file: DashboardPlan["files"][number] | undefined
  loading: boolean
  error: string
  item: TreeItem | undefined
}): string {
  const { plan, file, loading, error } = options
  if (!plan) {
    return loading
      ? "Loading Makina plans…"
      : error || "No plans found. Use /makina-plan to draft a proposal."
  }
  if (file) {
    return `# ${file.path}\n\n${file.content || "_This file is empty._"}`
  }
  if (options.item?.kind === "timeline" || options.item?.kind === "workstream") {
    return "# Timeline"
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
  ]
    .filter(Boolean)
    .join("\n")
}

function createDashboardDetail(options: {
  current: () => DashboardPlan | undefined
  currentFile: () => DashboardPlan["files"][number] | undefined
  activeItem: () => TreeItem | undefined
  loading: () => boolean
  error: () => string
}): () => string {
  return () =>
    dashboardDetail({
      plan: options.current(),
      file: options.currentFile(),
      item: options.activeItem(),
      loading: options.loading(),
      error: options.error(),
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
  timelineExpanded: () => string[]
  collapsedWorkstreams: () => string[]
  views: () => TimelineView[]
  activeItem: () => TreeItem | undefined
  selected: () => number
  focusedPane: () => "plans" | "details"
  setSelected: (value: number | ((previous: number) => number)) => unknown
  sidebarLabelLimit: () => number
  detail: () => string
  current: () => DashboardPlan | undefined
  currentFile: () => DashboardPlan["files"][number] | undefined
}

function DashboardLayout({ options }: { options: DashboardLayoutOptions }) {
  const { props, theme } = options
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

function DashboardHeader({ options }: { options: DashboardLayoutOptions }) {
  const { props, theme, plans } = options
  return (
    <box flexDirection="row" paddingX={1} height={1}>
      <text fg={theme.accent}>Makina</text>
      <text fg={theme.muted} truncate={true}>
        {`  ${props.context.ui.format.path(props.root)}  ·  ${plans().length} plan(s)`}
      </text>
    </box>
  )
}

function DashboardPlanTree({ options }: { options: DashboardLayoutOptions }) {
  const { plans, treeItems, expanded, selected, setSelected, sidebarLabelLimit, theme } = options
  return (
    <box width="34%" minWidth={28} maxWidth={52} backgroundColor={theme.raised}>
      <select
        height="100%"
        options={dashboardTreeOptions({
          items: treeItems(),
          plans: plans(),
          expanded: expanded(),
          labelLimit: sidebarLabelLimit,
          views: options.views(),
          timelineExpanded: options.timelineExpanded(),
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
  labelLimit: () => number
  views: TimelineView[]
  timelineExpanded: string[]
}): DashboardTreeOption[] {
  const { items, plans, expanded, labelLimit, views, timelineExpanded } = options
  return items.map((item) => {
    const view = views[item.planIndex]
    const limit = labelLimit()
    if (item.kind === "timeline") {
      const owner = plans[item.planIndex]!
      return timelineTreeOption(owner, view, timelineExpanded, limit)
    }
    if (item.kind === "workstream") {
      return workstreamTreeOption(view, item.groupIndex, limit)
    }
    if (item.kind === "file") {
      return fileTreeOption(plans[item.planIndex], item.fileIndex, limit)
    }
    const plan = plans[item.planIndex]!
    return planTreeOption(plan, expanded.includes(plan.slug), limit)
  })
}

function timelineTreeOption(
  owner: DashboardPlan,
  view: TimelineView | undefined,
  timelineExpanded: string[],
  labelLimit: number,
): DashboardTreeOption {
  const marker = timelineExpanded.includes(owner.slug) ? "▾" : "▸"
  return {
    name: truncateLabel(
      `${TIMELINE_ROW_INDENT}${view?.grouped ? `${marker} ` : ""}${TIMELINE_ROW_NAME}`,
      labelLimit,
    ),
    description: taskCount(owner.tasks.length),
  }
}

function workstreamTreeOption(
  view: TimelineView | undefined,
  groupIndex: number,
  labelLimit: number,
): DashboardTreeOption {
  return {
    name: truncateLabel(
      `${WORKSTREAM_ROW_INDENT}${view?.groups[groupIndex]?.label ?? ""}`,
      labelLimit,
    ),
    description: "Workstream",
  }
}

function fileTreeOption(
  plan: DashboardPlan | undefined,
  fileIndex: number,
  labelLimit: number,
): DashboardTreeOption {
  const file = plan?.files[fileIndex]
  return {
    name: truncateLabel(`  ${file?.path ?? "unknown file"}`, labelLimit),
    description: file?.path.startsWith("tasks/") ? "Task packet" : "Plan document",
  }
}

function planTreeOption(
  plan: DashboardPlan,
  expanded: boolean,
  labelLimit: number,
): DashboardTreeOption {
  const marker = expanded ? "▾" : "▸"
  return {
    name: truncateLabel(`${marker} ${plan.slug}`, labelLimit),
    description: truncateLabel(
      `${plan.staged ? "DRAFT" : plan.status} · ${plan.planningBranch ?? executionLabel(plan)}`,
      labelLimit,
    ),
  }
}

function DashboardDetailPane({ options }: { options: DashboardLayoutOptions }) {
  const { theme, syntaxStyle, focusedPane, detail } = options
  return (
    <scrollbox
      flexGrow={1}
      focused={focusedPane() === "details"}
      stickyStart="top"
      paddingLeft={2}
      paddingRight={1}
    >
      <markdown content={detail()} syntaxStyle={syntaxStyle} fg={theme.fg} width="100%" />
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
      <Show
        when={
          options.activeItem()?.kind === "timeline" || options.activeItem()?.kind === "workstream"
        }
      >
        <DashboardTimeline
          view={() => options.views()[options.activeItem()!.planIndex]!}
          collapsed={(key) =>
            options
              .collapsedWorkstreams()
              .includes(workstreamCollapseKey(options.current()!.slug, key))
          }
          theme={theme}
        />
      </Show>
    </scrollbox>
  )
}

function taskCount(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`
}

function timelineGroupHeader(label: string, count: number, collapsed: boolean): string {
  return TIMELINE_GROUP_HEADER_TEMPLATE.replace(
    "{marker}",
    collapsed ? TIMELINE_GROUP_MARKER_COLLAPSED : TIMELINE_GROUP_MARKER_EXPANDED,
  )
    .replace("{count}", String(count))
    .replace("{taskWord}", count === 1 ? "task" : "tasks")
    .replace("{label}", () => label)
}

function DashboardTimeline(props: {
  view: () => TimelineView
  collapsed: (key: string) => boolean
  theme: DashboardTheme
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
        <text fg={props.theme.muted}>{view().header}</text>
      </Show>
      <For each={view().groups}>
        {(group) => (
          <>
            <Show when={view().grouped}>
              <text fg={props.theme.accent}>
                {timelineGroupHeader(group.label, group.rows.length, props.collapsed(group.key))}
              </text>
            </Show>
            <Show when={!(view().grouped && props.collapsed(group.key))}>
              <For each={group.rows.filter((row) => row.reasons.length === 0)}>
                {(row) => (
                  <Show
                    when={view().mode === "chart"}
                    fallback={<text fg={colors[row.task.status]}>{row.line}</text>}
                  >
                    <text>
                      <span {...spanFg(props.theme.fg)}>{row.label}</span>
                      {/* The label has already consumed the bar's absolute offset columns. */}
                      <span {...spanFg(colors[row.task.status])}>
                        {row.bar.slice(row.label.length)}
                      </span>
                    </text>
                  </Show>
                )}
              </For>
              <Show when={group.rows.some((row) => row.reasons.length > 0)}>
                <text fg={props.theme.warning}>Unresolved</text>
                <For each={group.rows.filter((row) => row.reasons.length > 0)}>
                  {(row) => <text fg={props.theme.warning}>{row.line}</text>}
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
  context: TuiContext
  props: MakinaDashboardProps
  current: () => DashboardPlan | undefined
  activeItem: () => TreeItem | undefined
  treeItems: () => TreeItem[]
  reload: () => Promise<void>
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
  context.keymap.layer(() => ({
    mode: "global",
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
      title: "Request safe stop",
      bind: "s",
      enabled: () => current()?.execution === "running",
      run: () => {
        const plan = current()
        if (plan) ignoreRejection(stop(plan))
      },
    },
  ]
}

function dashboardNavigationCommands(options: DashboardKeyOptions) {
  const { props, activeItem, treeItems, expandSelected, collapseSelected } = options
  const { focusedPane, setFocusedPane, setSelected } = options
  return [
    {
      id: "makina.dashboard.pane",
      title: "Switch dashboard pane",
      bind: "tab",
      run: () => setFocusedPane((value) => (value === "plans" ? "details" : "plans")),
    },
    {
      id: "makina.dashboard.plan.previous",
      title: "Previous plan or file",
      bind: "up",
      enabled: () => focusedPane() === "plans" && treeItems().length > 0,
      run: () => setSelected((index) => (index + treeItems().length - 1) % treeItems().length),
    },
    {
      id: "makina.dashboard.plan.next",
      title: "Next plan or file",
      bind: "down",
      enabled: () => focusedPane() === "plans" && treeItems().length > 0,
      run: () => setSelected((index) => (index + 1) % treeItems().length),
    },
    {
      id: "makina.dashboard.tree.expand.right",
      title: "Expand selected plan",
      bind: "right",
      enabled: () =>
        focusedPane() === "plans" && activeItem() !== undefined && activeItem()?.kind !== "file",
      run: expandSelected,
    },
    {
      id: "makina.dashboard.tree.expand.enter",
      title: "Expand selected plan",
      bind: "enter",
      enabled: () =>
        focusedPane() === "plans" && activeItem() !== undefined && activeItem()?.kind !== "file",
      run: expandSelected,
    },
    {
      id: "makina.dashboard.tree.collapse",
      title: "Collapse plan or close Makina",
      bind: "left",
      enabled: () => focusedPane() === "plans",
      run: collapseSelected,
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

async function startDashboardRun(options: {
  props: MakinaDashboardProps
  plan: DashboardPlan
  reload: () => Promise<void>
}): Promise<void> {
  const { props, plan, reload } = options
  if (await refuseRun(props, plan)) {
    return
  }
  try {
    const sessionId = await runSessionId(props, plan)
    if (!sessionId) {
      return
    }
    await props.context.client.session.command({
      sessionID: sessionId,
      name: "makina-implement",
      text: plan.slug,
      delivery: props.context.data.session.status(sessionId) === "running" ? "queue" : "steer",
    })
    if (props.context.ui.tabs.enabled()) {
      props.context.ui.tabs.focus(sessionId)
    }
    await props.context.ui.toast.show({
      title: "Makina run started",
      message: `${plan.slug} is running in its session; the dashboard will update as checkpoints change.`,
      variant: "success",
    })
    await reload()
  } catch (cause) {
    await props.context.ui.toast.show({
      title: "Could not start Makina run",
      message: errorMessage(cause),
      variant: "error",
    })
  }
}

async function refuseRun(props: MakinaDashboardProps, plan: DashboardPlan): Promise<boolean> {
  if (plan.staged) {
    await props.context.ui.toast.show({
      title: "Draft not runnable",
      message: "Approve the staged proposal before running it.",
      variant: "info",
    })
    return true
  }
  if (plan.execution === "running" || plan.execution === "stop requested") {
    await props.context.ui.toast.show({
      message: `${plan.slug} is already running.`,
      variant: "info",
    })
    return true
  }
  return false
}

/** Resume the checkpoint's available session, or create a child pinned to the selected model. */
async function runSessionId(
  props: MakinaDashboardProps,
  plan: DashboardPlan,
): Promise<string | undefined> {
  const oldId = plan.checkpoint?.invokingSessionID
  if (oldId && props.context.data.session.get(oldId)) {
    return oldId
  }
  const model = selectedModelRef(props.context)
  if (!model) {
    await props.context.ui.toast.show({
      title: "Select a model first",
      message:
        "Makina refuses to create a run session without a selected model — the run session is where the factory's turns evolve, and a model-less session runs on an arbitrary catalog default.",
      variant: "error",
      duration: 8000,
    })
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
  reload: () => Promise<void>
}): Promise<void> {
  const { props, plan, reload } = options
  if (plan.execution !== "running") {
    return
  }
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Stop ${plan.slug}?`,
    message:
      "Makina finishes in-flight tasks, preserves landed work, then stops at a safe boundary.",
    label: { confirm: "Request safe stop", cancel: "Keep running" },
  })
  if (!confirmed) {
    return
  }
  try {
    await requestStop(props.root, plan.slug)
    await reload()
    await props.context.ui.toast.show({
      title: "Stop requested",
      message: `${plan.slug} will stop at a safe task boundary.`,
      variant: "info",
    })
  } catch (cause) {
    await props.context.ui.toast.show({
      title: "Could not request stop",
      message: errorMessage(cause),
      variant: "error",
    })
  }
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
        <MakinaDashboard
          root={
            context.data.session.get(panel.sessionID)?.location.directory ??
            context.location?.directory ??
            context.data.location.default().directory
          }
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
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "makina.dashboard.open",
        title: "Open Makina dashboard",
        group: "Makina",
        palette: true,
        slash: { name: "makina" },
        run: () => {
          ignoreRejection(
            openDashboardTab(context, panelName, dashboardSessions, saveDashboardSessions),
          )
        },
      },
    ],
  }))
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
  const invoking = context.location ?? context.data.location.default()
  const location = {
    ...invoking,
    directory: (await isGitRepo(invoking.directory))
      ? await repositoryRoot(invoking.directory)
      : invoking.directory,
  }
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

  await showDashboardPanel(context, panelName, session.id)
}

function findActiveDashboardSession(context: TuiContext, directory: string) {
  return context.data.session
    .list()
    .find(
      (candidate) =>
        !candidate.parentID &&
        candidate.location.directory === directory &&
        candidate.metadata?.["makina.dashboard"] === true,
    )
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
  return session?.location.directory === directory &&
    session.metadata?.["makina.dashboard"] === true
    ? session
    : undefined
}

async function createDashboardSession(context: TuiContext, location: { directory: string }) {
  try {
    const model = selectedModelRef(context)
    if (!model) {
      await context.ui.toast.show({
        title: "Select a model first",
        message: "Makina refuses to create a dashboard session without a selected model.",
        variant: "error",
      })
      return
    }
    return await context.client.session.create({
      title: "Makina",
      location,
      metadata: { "makina.dashboard": true },
      model,
    })
  } catch (cause) {
    await context.ui.toast.show({
      title: "Could not open Makina",
      message: errorMessage(cause),
      variant: "error",
    })
  }
}

async function showDashboardPanel(
  context: TuiContext,
  panelName: string,
  sessionId: string,
): Promise<void> {
  const activePanel = context.ui.panel.current()
  if (activePanel?.name === panelName && activePanel.sessionID === sessionId) {
    return
  }
  if (!context.ui.panel.open(panelName, { presentation: "fullscreen" })) {
    await context.ui.toast.show({
      title: "Could not open Makina",
      message: "The session panel is unavailable in this view.",
      variant: "warning",
    })
  }
}
