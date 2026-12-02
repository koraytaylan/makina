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
import { truncateLabel, truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, onCleanup, Show } from "solid-js"
import type { PlanTimeline } from "./tuiDashboardModel.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"
import {
  DASHBOARD_FOOTER_HINT,
  DASHBOARD_TITLE,
  executionLabel,
  planCount,
  planEntrySuffix,
} from "./tuiDashboardTheme.tsx"
import type { DashboardLayoutOptions } from "./tuiDashboardTimeline.tsx"
import { DashboardTimeline } from "./tuiDashboardTimelineView.tsx"

function DashboardLayout(layoutProps: { options: DashboardLayoutOptions }) {
  const { theme } = layoutProps.options
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.background}>
      <DashboardHeader options={layoutProps.options} />
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <DashboardPlanTree options={layoutProps.options} />
        <DashboardDetailPane options={layoutProps.options} />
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
function DashboardHeader(layoutProps: { options: DashboardLayoutOptions }) {
  const { props, theme, plans } = layoutProps.options
  const refreshError = () => {
    if (layoutProps.options.current()) {
      return layoutProps.options.error()
    }
    return ""
  }
  return (
    <box flexDirection="row" paddingX={1} height={1}>
      <text fg={theme.accent}>{DASHBOARD_TITLE}</text>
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

function DashboardPlanTree(layoutProps: { options: DashboardLayoutOptions }) {
  const { plans, treeItems, expanded, selected, setSelected, sidebarLabelLimit, theme } =
    layoutProps.options
  return (
    <box
      id={DASHBOARD_SIDEBAR_ID}
      width={dashboardSidebarWidth(layoutProps.options.props.panelWidth)}
      flexShrink={0}
      backgroundColor={theme.raised}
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
    const plan = plans[item.planIndex]
    if (plan === undefined) {
      throw new Error(`Dashboard plan ${item.planIndex} is missing`)
    }
    const view = options.views[item.planIndex]
    return (
      planChildTreeOption({ item, plan, view, branches: options.branches, limit }) ??
      planTreeOption(plan, expanded.includes(planIdentity(plan)), limit)
    )
  })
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

function DashboardDetailPane(layoutProps: { options: DashboardLayoutOptions }) {
  const { theme, syntaxStyle, focusedPane, detail } = layoutProps.options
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
        content={layoutProps.options.timeline.fileDetail() ?? detail()}
        syntaxStyle={syntaxStyle}
        fg={theme.fg}
        width="100%"
      />
      <Show
        when={layoutProps.options.activeItem()?.kind === "plan" && layoutProps.options.current()}
      >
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

function DashboardFooter(footerProps: { theme: DashboardTheme }) {
  return (
    <box height={1} paddingX={1}>
      <text fg={footerProps.theme.muted}>{DASHBOARD_FOOTER_HINT}</text>
    </box>
  )
}

export { DashboardLayout }
