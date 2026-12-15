/**
 * The task detail tab of the OpenCode run panel and the tab strip above it: a press on a task
 * opens its detail beside the Now tab, the detail shows the task's header and its full log
 * (every line its stage events reported, oldest first), and a detail tab closes with its own ×.
 */

import { truncateLabel } from "@makina/core/displayWidth.ts"
import { IN_PROGRESS_KEY } from "@makina/core/externalKeys.ts"
import { formatDuration } from "@makina/core/progress.ts"
import { TASK_LOG_GLYPHS, type TaskLogLine } from "@makina/core/taskLog.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { For, Index, Match, Show, Switch } from "solid-js"
import { CARD_CHROME } from "./runViewLayout.ts"
import {
  logLineColor,
  logTextColor,
  type SidebarPalette,
  spanProps,
  stageColor,
  taskStyles,
} from "./taskStageDraw.ts"
import { leftClickProps } from "./tuiPress.ts"
import { OVERVIEW_TAB, type TaskDetailEntry, type TaskLogRead } from "./tuiSidebarLive.ts"

/** The label of the first tab, which is the Now view itself. */
const OVERVIEW_LABEL = "Now"

/** The most characters a tab's label keeps, so a long task id cannot push its close button off the strip. */
const TAB_LABEL_CHARACTERS = 18

/** The glyph of a detail tab's close button. */
const CLOSE_GLYPH = "×"

/** The heading of a detail tab's log, before its line count. */
const LOG_HEADING = "LOG"

/** The line a detail tab's log shows while the task has no log lines. */
const EMPTY_LOG_TEXT = "No log lines yet."

/** The line a detail tab's log shows while its file is being read for the first time. */
const READING_LOG_TEXT = "Reading the log…"

/** The line a detail tab shows when its task has left its plan. */
const MISSING_TASK_TEXT = "This task is no longer in its plan."

/** A tab the strip draws: its key and its label. */
interface RunTab {
  readonly key: string
  readonly label: string
}

/** The props every part of the detail tab draws with. */
interface DetailDrawing {
  readonly width: number
  readonly spinner: string
  readonly palette: SidebarPalette
  readonly theme: TuiContext["theme"]
}

/** The totals of a task that has them: its run time and its spend, joined; empty when it has neither. */
function totalsOf(entry: TaskDetailEntry): string {
  const parts: string[] = []
  if (entry.task.elapsedMs !== undefined) {
    parts.push(formatDuration(entry.task.elapsedMs))
  }
  if (entry.task.tokens !== undefined) {
    parts.push(formatTokenTotal(entry.task.tokens))
  }
  return parts.join(" · ")
}

/** The header of a detail tab: the task's id and title, its plan, stage and status, its note, its totals and its cause. */
function DetailHeader(props: DetailDrawing & { entry: TaskDetailEntry }) {
  const { theme } = props
  const status = () => taskStyles(props.palette)[props.entry.status]
  const stage = () => props.entry.task.stage ?? ""
  const totals = () => totalsOf(props.entry)
  const mark = () => {
    if (props.entry.status === IN_PROGRESS_KEY) {
      return props.spinner
    }
    return status().icon
  }
  const title = () =>
    truncateLabel(
      props.entry.task.title,
      props.width - CARD_CHROME - props.entry.task.id.length - 2,
    )
  return (
    <box flexDirection="column">
      <text wrapMode="none" truncate={true}>
        <span {...spanProps(status().color)}>{`${mark()} `}</span>
        <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{props.entry.task.id}</span>
        <span {...spanProps(theme.text.base)}>{` ${title()}`}</span>
      </text>
      <text wrapMode="none" truncate={true}>
        <span {...spanProps(stageColor(stage(), props.palette), TextAttributes.BOLD)}>
          {stage()}
        </span>
        <span {...spanProps(theme.text.muted)}>{` · ${props.entry.plan} · ${status().label}`}</span>
      </text>
      <Show when={props.entry.detail !== ""}>
        <text fg={theme.text.muted} wrapMode="word">
          {props.entry.detail}
        </text>
      </Show>
      <Show when={totals() !== ""}>
        <text fg={theme.text.muted}>{totals()}</text>
      </Show>
      <Show when={props.entry.cause !== undefined}>
        <text fg={theme.text.muted} attributes={TextAttributes.DIM} wrapMode="word">
          {props.entry.cause}
        </text>
      </Show>
    </box>
  )
}

/** One line of a detail tab's log: its glyph, then its text, wrapped to the panel so none is cut. */
function LogLine(props: { line: TaskLogLine; palette: SidebarPalette }) {
  return (
    <text wrapMode="word">
      <span {...spanProps(logLineColor(props.line.kind, props.palette))}>
        {`${TASK_LOG_GLYPHS[props.line.kind]} `}
      </span>
      <span {...spanProps(logTextColor(props.line.kind, props.palette))}>{props.line.text}</span>
    </text>
  )
}

/** The lines a read holds, none when it failed. */
function linesOf(read: TaskLogRead): readonly TaskLogLine[] {
  if ("lines" in read) {
    return read.lines
  }
  return []
}

/** The reason a read failed, empty when it did not. */
function errorOf(read: TaskLogRead): string {
  if ("error" in read) {
    return read.error
  }
  return ""
}

/** The full log of a detail tab: a heading with the line count, then every line in order. */
function DetailLog(props: {
  read: TaskLogRead
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { theme } = props
  return (
    <Switch>
      <Match when={"error" in props.read && props.read}>
        {(read) => (
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            {errorOf(read())}
          </text>
        )}
      </Match>
      <Match when={"lines" in props.read && props.read}>
        {(read) => (
          <box flexDirection="column">
            <text attributes={TextAttributes.BOLD}>
              {`${LOG_HEADING} `}
              <span {...spanProps(theme.text.muted, TextAttributes.DIM)}>
                {String(linesOf(read()).length)}
              </span>
            </text>
            <Show
              when={linesOf(read()).length > 0}
              fallback={<text fg={theme.text.muted}>{EMPTY_LOG_TEXT}</text>}
            >
              <Index each={linesOf(read())}>
                {(line) => <LogLine line={line()} palette={props.palette} />}
              </Index>
            </Show>
          </box>
        )}
      </Match>
    </Switch>
  )
}

/**
 * A detail tab: the task's header, then its full log. `entry` is undefined when the task has left
 * its plan, which the tab says rather than drawing nothing; `read` is undefined until the log is read.
 */
function TaskDetailView(
  props: DetailDrawing & { entry: TaskDetailEntry | undefined; read: TaskLogRead | undefined },
) {
  return (
    <Show
      when={props.entry}
      fallback={<text fg={props.theme.text.muted}>{MISSING_TASK_TEXT}</text>}
    >
      {(entry) => (
        <box flexDirection="column">
          <DetailHeader
            entry={entry()}
            width={props.width}
            spinner={props.spinner}
            palette={props.palette}
            theme={props.theme}
          />
          <box marginTop={1}>
            <Show
              when={props.read !== undefined && props.read}
              fallback={<text fg={props.theme.text.muted}>{READING_LOG_TEXT}</text>}
            >
              {(read) => <DetailLog read={read()} palette={props.palette} theme={props.theme} />}
            </Show>
          </box>
        </box>
      )}
    </Show>
  )
}

/** The text color of a tab: the accent for the active one, muted for the rest. */
function tabColor(active: boolean, theme: TuiContext["theme"]) {
  if (active) {
    return theme.hue.accent[400]
  }
  return theme.text.muted
}

/** The text attributes of a tab: bold for the active one. */
function tabAttributes(active: boolean): number {
  if (active) {
    return TextAttributes.BOLD
  }
  return TextAttributes.NONE
}

/** The tab strip: the Now tab, then one tab per open detail, each with its own close button. */
function RunTabStrip(props: {
  tabs: readonly RunTab[]
  active: string
  theme: TuiContext["theme"]
  onSelect: (key: string) => void
  onClose: (key: string) => void
}) {
  const { theme } = props
  const tabs = () => [{ key: OVERVIEW_TAB, label: OVERVIEW_LABEL }, ...props.tabs]
  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={1} marginBottom={1}>
      <For each={tabs()}>
        {(tab) => {
          const active = () => tab.key === props.active
          return (
            <box flexDirection="row">
              <box {...leftClickProps(() => props.onSelect(tab.key))}>
                <text
                  fg={tabColor(active(), theme)}
                  attributes={tabAttributes(active())}
                  wrapMode="none"
                >
                  {` ${truncateLabel(tab.label, TAB_LABEL_CHARACTERS)} `}
                </text>
              </box>
              <Show when={tab.key !== OVERVIEW_TAB}>
                <box {...leftClickProps(() => props.onClose(tab.key))}>
                  <text fg={theme.text.muted}>{CLOSE_GLYPH}</text>
                </box>
              </Show>
            </box>
          )
        }}
      </For>
    </box>
  )
}

export { RunTabStrip, TaskDetailView }
