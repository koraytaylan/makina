/**
 * The Makina run panel's drawing for OpenCode: the Now view of the session's checkout, the same words
 * the second host's pane shows, laid out for a terminal panel. A header with the state word, then each
 * piece of work under way as a block (its subject, its rail with the current step lit, its sentence and
 * progress) with the cards and agent rows of what is at work, then the rest text and the quiet lists.
 * A press on a task opens its detail tab beside the Now tab; a press on an action's line runs it
 * (`./tuiNowActions.ts`). The panel measures its own width and follows the narrow rules under 44 columns.
 */

import { ignoreRejection } from "@makina/core/noop.ts"
import { runTaskSpinnerFrame } from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import type { Drawing } from "./nowDrawText.ts"
import { isNarrow, RUN_VIEW_PADDING, runViewContentWidth } from "./runViewLayout.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import { type DetailTabs, useDetailTabs } from "./tuiDetailTabs.ts"
import { pressNowAction, releaseSeenActions, scopeOf } from "./tuiNowActions.ts"
import { NowPanel } from "./tuiNowPanel.tsx"
import type { ListProps } from "./tuiNowTypes.ts"
import { sidebarPalette } from "./tuiPalette.ts"
import {
  detailEntry,
  type LiveSnapshot,
  OVERVIEW_TAB,
  type TaskDetailRef,
  taskDetailKey,
  useLiveView,
} from "./tuiSidebarLive.ts"
import { watchSessionSwitch } from "./tuiSidebarPoll.ts"
import { RunTabStrip, TaskDetailView } from "./tuiTaskDetail.tsx"

/**
 * The run view for one session: the Now view of its checkout, and a tab per task whose detail is
 * open beside the Now tab. It measures its own width and fits its parts to it, so it reads the same
 * in a narrow panel as in a wide one.
 */
function RunSidebarView(props: { context: TuiContext; sessionID: string }) {
  const { context } = props
  const detail = useDetailTabs()
  watchSessionSwitch(
    () => props.sessionID,
    () => detail.reset(),
  )
  const { snapshot, frame, error, reload } = useLiveView(
    context,
    () => props.sessionID,
    detail.refs,
  )
  const [measured, setMeasured] = createSignal(0)
  const drawing = createMemo<Drawing>(() => {
    const width = runViewContentWidth(measured())
    return { width, narrow: isNarrow(width), spinner: runTaskSpinnerFrame(frame()) }
  })
  const openDetail = (ref: TaskDetailRef) => {
    detail.open(ref)
    ignoreRejection(reload())
  }
  // An action pressed stays held until a poll no longer offers it: that is when its effect shows.
  createEffect(() => {
    const view = snapshot()?.view
    if (view !== undefined) {
      releaseSeenActions(scopeOf(context, props.sessionID), view)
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
        onAct={(action) => {
          if (action.kind === "log") {
            if (action.plan !== undefined && action.task !== undefined) {
              openDetail({ plan: action.plan, task: action.task })
            }
            return
          }
          ignoreRejection(pressNowAction(context, action).then(() => reload()))
        }}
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
