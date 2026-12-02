/** Widest the dashboard sidebar grows, in columns. */
const SIDEBAR_MAX_WIDTH = 52
/** Sidebar share of the panel between its clamps. */
const SIDEBAR_WIDTH_RATIO = 0.34
/** Smallest label budget for a sidebar row, even in a clipped sidebar. */
const SIDEBAR_LABEL_MIN_WIDTH = 12
/** Sidebar columns reserved outside a row label (selection marker, padding, scroll indicator). */
const SIDEBAR_LABEL_PADDING = 5
/** Columns the detail pane's vertical scrollbar takes from its content. */
const DETAIL_SCROLLBAR_WIDTH = 1

/** Narrowest the dashboard sidebar shrinks while the panel can hold it. */
export const SIDEBAR_MIN_WIDTH = 28
/** The detail pane's rendered left padding, in columns. */
export const DETAIL_PADDING_LEFT = 2
/** The detail pane's rendered right padding, in columns. */
export const DETAIL_PADDING_RIGHT = 1

/** Renderable id of the sidebar column, the single owner of its width. */
export const DASHBOARD_SIDEBAR_ID = "makina.dashboard.sidebar"
/** Renderable id of the scrolling detail pane beside the sidebar. */
export const DASHBOARD_DETAIL_ID = "makina.dashboard.detail"
/** Renderable id of the selected timeline row, used to reveal it when scrolling. */
export const DASHBOARD_TIMELINE_SELECTED_ID = "makina.timeline.selected"

/**
 * The sidebar's exact rendered width: a clamped share of the panel that never
 * exceeds the panel itself. The layout renders this number with flex shrinking
 * disabled, so label limits and the detail width derive from the same columns.
 */
export function dashboardSidebarWidth(panelWidth: number): number {
  const panel = Math.max(0, Math.floor(panelWidth))
  return Math.min(
    panel,
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.floor(panel * SIDEBAR_WIDTH_RATIO)),
  )
}

/** Display columns available to one sidebar row label. */
export function dashboardLabelLimit(panelWidth: number): number {
  return Math.max(
    SIDEBAR_LABEL_MIN_WIDTH,
    dashboardSidebarWidth(panelWidth) - SIDEBAR_LABEL_PADDING,
  )
}

/** Columns available to detail content beside the sidebar, its padding and its scrollbar. */
export function detailContentWidth(panelWidth: number): number {
  return Math.max(
    0,
    Math.floor(panelWidth) -
      dashboardSidebarWidth(panelWidth) -
      DETAIL_PADDING_LEFT -
      DETAIL_PADDING_RIGHT -
      DETAIL_SCROLLBAR_WIDTH,
  )
}
