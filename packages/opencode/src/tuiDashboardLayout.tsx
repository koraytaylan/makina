import {
  dependencyViews,
  needsText,
  type PlanDependencyView,
  unblocksText,
} from "@makina/core/dashboardDependencies.ts"
import {
  DASHBOARD_DETAIL_ID,
  DASHBOARD_SIDEBAR_ID,
  DASHBOARD_TIMELINE_SELECTED_ID,
  DETAIL_PADDING_LEFT,
  DETAIL_PADDING_RIGHT,
  dashboardSidebarWidth,
} from "@makina/core/dashboardLayout.ts"
import {
  planChildTreeOption,
  planIdentity,
  type TreeItem,
  treeMarker,
} from "@makina/core/dashboardTree.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { truncateLabel } from "@makina/core/displayWidth.ts"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, onCleanup, Show } from "solid-js"
import type { PlanTimeline } from "./tuiDashboardModel.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"
import {
  DASHBOARD_FOOTER_HINT,
  DASHBOARD_TITLE,
  DASHBOARD_WORK_HINT,
  executionLabel,
  planCount,
  planEntrySuffix,
} from "./tuiDashboardTheme.tsx"
import type { DashboardLayoutOptions } from "./tuiDashboardTimeline.tsx"
import { DashboardTimeline } from "./tuiDashboardTimelineView.tsx"
import { workHeaderNote } from "./tuiDashboardWork.ts"

function DashboardLayout(layoutProps: { options: DashboardLayoutOptions }) {
  const { theme } = layoutProps.options
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme().background}>
      <DashboardHeader options={layoutProps.options} />
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <DashboardPlanTree options={layoutProps.options} />
        <DashboardDetailPane options={layoutProps.options} />
      </box>
      <DashboardFooter theme={theme} hasWork={layoutProps.options.work() !== undefined} />
    </box>
  )
}

/**
 * Header naming the root and plan count. A failed reload is flagged here while
 * a plan is selected, so a stale snapshot never reads as current; with no plan
 * selected the detail pane already shows the failure instead.
 */
function DashboardHeader(layoutProps: { options: DashboardLayoutOptions }) {
  const { props, theme, plans, work } = layoutProps.options
  const refreshError = () => {
    if (layoutProps.options.current()) {
      return layoutProps.options.error()
    }
    return ""
  }
  return (
    <box flexDirection="row" paddingX={1} height={1}>
      <text fg={theme().accent}>{DASHBOARD_TITLE}</text>
      <text fg={theme().muted} truncate={true}>
        {`  ${props.context.ui.format.path(props.root)}  ·  ${planCount(plans().length)}${workNote(work())}`}
      </text>
      <Show when={refreshError()}>
        {(error) => (
          <text fg={theme().error} flexShrink={0}>
            {` · refresh failed: ${truncateReason(error())}`}
          </text>
        )}
      </Show>
    </box>
  )
}

/** The header's note on the tracker's work, with its separator, or nothing when the plans are the source. */
function workNote(work?: DashboardWork): string {
  const note = workHeaderNote(work)
  if (note === "") {
    return ""
  }
  return `  ·  ${note}`
}

function DashboardPlanTree(layoutProps: { options: DashboardLayoutOptions }) {
  const { plans, treeItems, expanded, selected, setSelected, sidebarLabelLimit, theme } =
    layoutProps.options
  return (
    <box
      id={DASHBOARD_SIDEBAR_ID}
      width={dashboardSidebarWidth(layoutProps.options.props.panelWidth)}
      flexShrink={0}
      backgroundColor={theme().raised}
    >
      <select
        height="100%"
        options={dashboardTreeOptions({
          items: treeItems(),
          plans: plans(),
          expanded: expanded(),
          branches: layoutProps.options.branches(),
          views: layoutProps.options.views(),
          labelLimit: sidebarLabelLimit,
        })}
        focused={false}
        selectedIndex={selected()}
        backgroundColor={theme().raised}
        textColor={theme().muted}
        selectedBackgroundColor={theme().selected}
        selectedTextColor={theme().fg}
        descriptionColor={theme().muted}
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
  const dependencies = dependencyViews(plans)
  return items.map((item) => {
    const limit = labelLimit()
    const plan = plans[item.planIndex]
    if (plan === undefined) {
      throw new Error(`Dashboard plan ${item.planIndex} is missing`)
    }
    const view = options.views[item.planIndex]
    return (
      planChildTreeOption({ item, plan, view, branches: options.branches, limit }) ??
      planTreeOption(
        plan,
        expanded.includes(planIdentity(plan)),
        limit,
        dependencies[item.planIndex],
      )
    )
  })
}

/** The row's note on its dependencies: what it needs and what waits on it, empty for a plan with neither. */
function dependencyChip(view?: PlanDependencyView): string {
  if (view === undefined) {
    return ""
  }
  const parts: string[] = []
  if (view.needs.length > 0) {
    parts.push(`needs ${needsText(view.needs)}`)
  }
  if (view.unblocks.length > 0) {
    parts.push(`unblocks ${unblocksText(view.unblocks)}`)
  }
  return parts.map((part) => ` · ${part}`).join("")
}

function planTreeOption(
  plan: DashboardPlan,
  expanded: boolean,
  labelLimit: number,
  view?: PlanDependencyView,
): DashboardTreeOption {
  const marker = treeMarker(expanded)
  return {
    name: truncateLabel(`${marker} ${plan.slug}${planEntrySuffix(plan)}`, labelLimit),
    description: truncateLabel(
      `${plan.status} · ${plan.planningBranch ?? executionLabel(plan)}${dependencyChip(view)}`,
      labelLimit,
    ),
  }
}

function detailMarkdownContent(options: DashboardLayoutOptions): string {
  if (options.showWork()) {
    return options.detail()
  }
  return options.timeline.fileDetail() ?? options.detail()
}

function DashboardDetailPane(layoutProps: { options: DashboardLayoutOptions }) {
  const { theme, syntaxStyle, focusedPane } = layoutProps.options
  let scroll: ScrollBoxRenderable | undefined
  useTimelineSelection(layoutProps.options, () => scroll)
  return (
    <scrollbox
      ref={(node: ScrollBoxRenderable) => {
        scroll = node
      }}
      id={DASHBOARD_DETAIL_ID}
      flexGrow={1}
      focused={focusedPane() === "details" && !layoutProps.options.timeline.browsing()}
      stickyStart="top"
      paddingLeft={DETAIL_PADDING_LEFT}
      paddingRight={DETAIL_PADDING_RIGHT}
    >
      <markdown
        content={detailMarkdownContent(layoutProps.options)}
        syntaxStyle={syntaxStyle()}
        fg={theme().fg}
        width="100%"
      />
      <Show
        when={
          !layoutProps.options.showWork() &&
          layoutProps.options.activeItem()?.kind === "plan" &&
          layoutProps.options.current()
        }
      >
        {(plan) => (
          <markdown
            content={`## Scope\n${plan().scope.trim() || "No PLAN.md available."}`}
            syntaxStyle={syntaxStyle()}
            fg={theme().fg}
            width="100%"
          />
        )}
      </Show>
      <Show
        when={
          !layoutProps.options.showWork() &&
          layoutProps.options.activeItem()?.kind === "timeline" &&
          !layoutProps.options.timeline.fileDetail()
        }
      >
        <DashboardTimeline
          view={() => {
            const item = layoutProps.options.activeItem()
            if (item === undefined) {
              throw new Error("Timeline view requires an active item")
            }
            const view = layoutProps.options.views()[item.planIndex]
            if (view === undefined) {
              throw new Error(`Timeline view ${item.planIndex} is missing`)
            }
            return view
          }}
          collapsed={layoutProps.options.timeline.collapsed}
          theme={theme}
          selected={layoutProps.options.timeline.isSelected}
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
    if (!pending) {
      return
    }
    pending = false
    // Newly mounted timeline rows need a completed layout before their y positions are usable.
    revealTimelineSelection(scroll())
  }
  renderer.on("frame", reveal)
  onCleanup(() => renderer.off("frame", reveal))
}

function revealTimelineSelection(scroll?: ScrollBoxRenderable): void {
  const row = scroll?.findDescendantById(DASHBOARD_TIMELINE_SELECTED_ID)
  if (!(scroll && row)) {
    return
  }
  const offset = row.y - scroll.viewport.y
  if (offset < 0) {
    scroll.scrollBy(offset)
  } else if (offset >= scroll.viewport.height) {
    scroll.scrollBy(offset - scroll.viewport.height + 1)
  }
}

function DashboardFooter(footerProps: { theme: () => DashboardTheme; hasWork: boolean }) {
  const hint = () => {
    if (footerProps.hasWork) {
      return `${DASHBOARD_FOOTER_HINT} · ${DASHBOARD_WORK_HINT}`
    }
    return DASHBOARD_FOOTER_HINT
  }
  return (
    <box height={1} paddingX={1}>
      <text fg={footerProps.theme().muted}>{hint()}</text>
    </box>
  )
}

export { DashboardLayout }
