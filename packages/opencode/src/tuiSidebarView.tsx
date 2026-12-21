/**
 * The Makina run panel's drawing for OpenCode: the Now view of the session's checkout, the same words
 * the second host's pane shows, laid out for a terminal panel. A header with the state word, then each
 * piece of work under way as a block (its subject, its rail with the current step lit, its sentence and
 * progress) with the cards and agent rows of what is at work, then the rest text and the quiet lists.
 * A press on a task opens its detail tab beside the Now tab; a press on an action's line runs it
 * (`./tuiNowActions.ts`). The panel measures its own width and follows the narrow rules under 44 columns.
 */

import { ignoreRejection } from "@makina/core/noop.ts"
import type { NowAction, NowSection, NowView } from "@makina/core/nowViewTypes.ts"
import { runTaskSpinnerFrame } from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import type { Drawing } from "./nowDrawText.ts"
import { isNarrow, RUN_VIEW_PADDING, runViewContentWidth } from "./runViewLayout.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import { type DetailTabs, useDetailTabs } from "./tuiDetailTabs.ts"
import { pressNowAction, releaseSeenActions } from "./tuiNowActions.ts"
import { NowPanel } from "./tuiNowPanel.tsx"
import type { ListProps } from "./tuiNowTypes.ts"
import { sidebarPalette } from "./tuiPalette.ts"
import {
  detailEntry,
  type LiveSnapshot,
  OVERVIEW_TAB,
  type SidebarOrigin,
  type TaskDetailRef,
  taskDetailKey,
  useLiveView,
} from "./tuiSidebarLive.ts"
import { RunTabStrip, TaskDetailView } from "./tuiTaskDetail.tsx"

/** Collects interactive actions from sections in panel display order. */
function sectionActions(sections: readonly NowSection[]): NowAction[] {
  const actions: NowAction[] = []
  for (const section of sections) {
    if (section.kind === "cards") {
      for (const card of section.cards) {
        actions.push(...card.actions)
      }
    } else {
      for (const row of section.rows) {
        actions.push(...row.actions)
      }
    }
  }
  return actions
}

/** Collects every interactive action shown on the Now tab in display order. */
function viewActions(view: NowView | undefined): NowAction[] {
  if (view === undefined) {
    return []
  }
  // The watch's own stop is drawn above the blocks, or in the idle view.
  const actions: NowAction[] = [...(view.watch.actions ?? [])]
  for (const block of view.blocks) {
    actions.push(...block.actions)
    actions.push(...sectionActions(block.sections))
  }
  actions.push(...sectionActions(view.quiet))
  return actions
}

/** Cycles a tab key forward or backward across the Now tab and open detail tabs. */
function stepTabKey(tabs: readonly string[], current: string, delta: number): string {
  if (tabs.length === 0) {
    return OVERVIEW_TAB
  }
  const index = tabs.indexOf(current)
  let currentIndex = 0
  if (index >= 0) {
    currentIndex = index
  }
  return tabs[(currentIndex + delta + tabs.length) % tabs.length] ?? OVERVIEW_TAB
}

function registerSidebarKeys(options: {
  context: TuiContext
  focused: () => boolean
  detail: DetailTabs
  actions: () => readonly NowAction[]
  tabKeys: () => readonly string[]
  selectedAction: () => number
  setSelectedAction: (updater: (value: number) => number) => void
  onAct: (action: NowAction) => void
  onRefresh: () => void
}): void {
  const { context, detail, actions, tabKeys, selectedAction, setSelectedAction } = options
  context.keymap.layer(() => ({
    enabled: options.focused,
    commands: [
      {
        id: "makina.run-panel.action.previous",
        title: "Previous action in Makina run panel",
        bind: "up",
        enabled: () => detail.active() === OVERVIEW_TAB && actions().length > 0,
        run: () => setSelectedAction((index) => (index - 1 + actions().length) % actions().length),
      },
      {
        id: "makina.run-panel.action.next",
        title: "Next action in Makina run panel",
        bind: "down",
        enabled: () => detail.active() === OVERVIEW_TAB && actions().length > 0,
        run: () => setSelectedAction((index) => (index + 1) % actions().length),
      },
      {
        id: "makina.run-panel.action.activate",
        title: "Run selected action in Makina run panel",
        bind: "enter",
        enabled: () => detail.active() === OVERVIEW_TAB && actions().length > 0,
        run: () => {
          const action = actions()[selectedAction()]
          if (action !== undefined) {
            options.onAct(action)
          }
        },
      },
      {
        id: "makina.run-panel.tab.previous",
        title: "Previous detail tab in Makina run panel",
        bind: "left",
        enabled: () => detail.refs().length > 0,
        run: () => detail.setActive(stepTabKey(tabKeys(), detail.active(), -1)),
      },
      {
        id: "makina.run-panel.tab.next",
        title: "Next detail tab in Makina run panel",
        bind: "right",
        enabled: () => detail.refs().length > 0,
        run: () => detail.setActive(stepTabKey(tabKeys(), detail.active(), 1)),
      },
      {
        id: "makina.run-panel.tab.close",
        title: "Close detail tab in Makina run panel",
        bind: "x",
        enabled: () => detail.active() !== OVERVIEW_TAB,
        run: () => detail.close(detail.active()),
      },
      {
        id: "makina.run-panel.refresh",
        title: "Refresh Makina run panel",
        bind: "r",
        run: options.onRefresh,
      },
    ],
  }))
}

function useSidebarActions(options: {
  context: TuiContext
  focused: () => boolean
  detail: DetailTabs
  snapshot: () => LiveSnapshot | undefined
  openDetail: (ref: TaskDetailRef) => void
  reload: () => Promise<void>
}): (action: NowAction) => void {
  const [selectedAction, setSelectedAction] = createSignal(0)
  const actions = createMemo(() => viewActions(options.snapshot()?.view))
  const tabKeys = createMemo(() => [OVERVIEW_TAB, ...options.detail.tabs().map((tab) => tab.key)])
  const onAct = (action: NowAction) => {
    let origin: SidebarOrigin | undefined
    if (actions().includes(action)) {
      if (action.kind === "log" && action.plan !== undefined && action.task !== undefined) {
        options.openDetail({ plan: action.plan, task: action.task })
        return
      }
      origin = options.snapshot()?.origin
    }
    ignoreRejection(pressNowAction(options.context, action, origin).then(() => options.reload()))
  }
  createEffect(() => {
    const total = actions().length
    if (total === 0) {
      setSelectedAction(0)
    } else if (selectedAction() >= total) {
      setSelectedAction(total - 1)
    }
  })
  registerSidebarKeys({
    context: options.context,
    focused: options.focused,
    detail: options.detail,
    actions,
    tabKeys,
    selectedAction,
    setSelectedAction,
    onAct,
    onRefresh: () => ignoreRejection(options.reload()),
  })
  return onAct
}

/**
 * The run view for one session: the Now view of its checkout, and a tab per task whose detail is
 * open beside the Now tab. It measures its own width and fits its parts to it, so it reads the same
 * in a narrow panel as in a wide one. Plain navigation keys bind only when `props.focused` is true.
 */
function RunSidebarView(props: { context: TuiContext; sessionID: string; focused?: boolean }) {
  const { context } = props
  const detail = useDetailTabs()
  const { snapshot, frame, error, reload } = useLiveView(context, () => props.sessionID, detail)
  const [measured, setMeasured] = createSignal(0)
  const drawing = createMemo<Drawing>(() => {
    const width = runViewContentWidth(measured())
    return { width, narrow: isNarrow(width), spinner: runTaskSpinnerFrame(frame()) }
  })
  const openDetail = (ref: TaskDetailRef) => {
    detail.open(ref)
    ignoreRejection(reload())
  }
  const onAct = useSidebarActions({
    context,
    focused: () => props.focused === true,
    detail,
    snapshot,
    openDetail,
    reload,
  })
  // An action pressed stays held until a poll no longer offers it: that is when its effect shows.
  createEffect(() => {
    const current = snapshot()
    if (current !== undefined) {
      releaseSeenActions(current.origin.root, current.view)
    }
  })
  return (
    <box
      flexDirection="column"
      width="100%"
      paddingX={RUN_VIEW_PADDING}
      onSizeChange={function () {
        setMeasured(this.width)
      }}
    >
      <RunPanelBody
        detail={detail}
        snapshot={snapshot()}
        error={error()}
        drawing={drawing()}
        palette={sidebarPalette(context)}
        theme={context.theme}
        onOpen={openDetail}
        onAct={onAct}
      />
    </box>
  )
}

/** The tab strip above the body, then either the active detail tab or the Now tab. */
function RunPanelBody(props: {
  detail: DetailTabs
  snapshot: LiveSnapshot | undefined
  error: string
  drawing: Drawing
  palette: SidebarPalette
  theme: TuiContext["theme"]
  onOpen: (ref: TaskDetailRef) => void
  onAct: ListProps["onAct"]
}) {
  const activeEntry = createMemo(() => {
    const ref = props.detail.activeRef()
    if (ref === undefined || props.snapshot === undefined) {
      return
    }
    return detailEntry(props.snapshot, ref)
  })
  const activeRead = createMemo(() => {
    const ref = props.detail.activeRef()
    if (ref === undefined) {
      return
    }
    return props.snapshot?.logs.get(taskDetailKey(ref))
  })
  return (
    <>
      <Show when={props.detail.refs().length > 0}>
        <RunTabStrip
          tabs={props.detail.tabs()}
          active={props.detail.active()}
          theme={props.theme}
          onSelect={props.detail.setActive}
          onClose={props.detail.close}
        />
      </Show>
      <Show
        when={props.detail.active() === OVERVIEW_TAB}
        fallback={
          <TaskDetailView
            entry={activeEntry()}
            read={activeRead()}
            width={props.drawing.width}
            spinner={props.drawing.spinner}
            palette={props.palette}
            theme={props.theme}
          />
        }
      >
        <NowPanel
          view={props.snapshot?.view}
          error={props.error}
          drawing={props.drawing}
          palette={props.palette}
          onOpen={props.onOpen}
          onAct={props.onAct}
        />
      </Show>
    </>
  )
}

export { RunSidebarView }
