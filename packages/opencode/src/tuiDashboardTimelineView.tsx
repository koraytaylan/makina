import { DASHBOARD_TIMELINE_SELECTED_ID } from "@makina/core/dashboardLayout.ts"
import {
  chartTaskStatus,
  TASK_STATUS_WIDTH,
  taskCountWithGated,
} from "@makina/core/dashboardTaskStatus.ts"
import { treeMarker } from "@makina/core/dashboardTree.ts"
import { chartBarTail } from "@makina/core/dashboardWaveLabels.ts"
import type { WaveStatus } from "@makina/core/dashboardWaveTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "@makina/core/externalKeys.ts"
import type { RGBA } from "@opentui/core"
import { For, Show } from "solid-js"
import type { PlanTimeline, PlanWaveRow } from "./tuiDashboardModel.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"
import { NO_TASK_PACKETS_LABEL, UNRESOLVED_LABEL } from "./tuiDashboardTheme.tsx"

function timelineGroupHeader(group: PlanTimeline["groups"][number], collapsed: boolean): string {
  const marker = treeMarker(!collapsed)
  return `${marker} ${group.label} · ${taskCountWithGated(group.rows.map((row) => row.task))}`
}

/**
 * Selection id and highlight for one timeline row. Both keys are always present so
 * the renderer's prop spread clears them when the selection moves away.
 */
function selectedRowProps(selected: boolean, theme: DashboardTheme) {
  if (selected) {
    return { id: DASHBOARD_TIMELINE_SELECTED_ID, bg: theme.selected }
  }
  return { id: undefined, bg: undefined }
}

function DashboardTimeline(props: {
  view: () => PlanTimeline
  collapsed: (key: string) => boolean
  theme: () => DashboardTheme
  selected: (groupKey: string, row?: PlanWaveRow) => boolean
}) {
  const { view } = props
  const colors = (): Record<WaveStatus, RGBA | string> => {
    const current = props.theme()
    return {
      todo: current.muted,
      [IN_PROGRESS_KEY]: current.accent,
      [IN_REVIEW_KEY]: current.info,
      done: current.success,
      failed: current.error,
      unknown: current.warning,
    }
  }
  const spanFg = (fg: RGBA | string) => ({ fg })
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={view().groups.length === 0}>
        <text fg={props.theme().fg}>{NO_TASK_PACKETS_LABEL}</text>
      </Show>
      <Show when={view().subtitle}>
        <text fg={props.theme().muted}>{view().subtitle}</text>
      </Show>
      <Show when={view().header}>
        <text fg={props.theme().muted}>{" ".repeat(TASK_STATUS_WIDTH) + view().header}</text>
      </Show>
      <For each={view().groups}>
        {(group) => (
          <>
            <Show when={view().grouped}>
              <text
                {...selectedRowProps(props.selected(group.key), props.theme())}
                fg={props.theme().accent}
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
                        {...selectedRowProps(props.selected(group.key, row), props.theme())}
                        fg={colors()[row.task.status]}
                      >
                        {row.line}
                      </text>
                    }
                  >
                    <text {...selectedRowProps(props.selected(group.key, row), props.theme())}>
                      <span {...spanFg(colors()[row.task.status])}>
                        {chartTaskStatus(row.task)}
                      </span>
                      <span {...spanFg(props.theme().fg)}>{row.label}</span>
                      {/* Alignment after the label is measured in display columns, not code units. */}
                      <span {...spanFg(colors()[row.task.status])}>{chartBarTail(row)}</span>
                    </text>
                  </Show>
                )}
              </For>
              <Show when={group.rows.some((row) => row.reasons.length > 0)}>
                <text fg={props.theme().warning}>{UNRESOLVED_LABEL}</text>
                <For each={group.rows.filter((row) => row.reasons.length > 0)}>
                  {(row) => (
                    <text
                      {...selectedRowProps(props.selected(group.key, row), props.theme())}
                      fg={props.theme().warning}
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

export { DashboardTimeline }
