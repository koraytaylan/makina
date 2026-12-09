/**
 * The host phase part of the OpenCode run view: one block per live run that is not
 * working a task, naming what the host is doing (its final plan gates, an automatic
 * repair, a start or a stop) and, for a repair, the blocker being repaired; the reads
 * that failed while a run is drawn; and the list of the newest stage events.
 */

import { displayWidth, truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
import type { RunPhase, RunPhaseTone } from "@makina/core/runPhase.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { For, Show } from "solid-js"
import { type SidebarPalette, spanProps } from "./taskStageDraw.ts"

/** The mark before a phase's headline. */
const PHASE_MARK = "◆"

/** The heading of the newest stage events. */
const RECENT_HEADING = "RECENT"

/** The indent of a phase's detail lines under its headline. */
const DETAIL_INDENT = "  "

/** The color a phase's headline is drawn in. */
function toneColor(tone: RunPhaseTone, palette: SidebarPalette) {
  if (tone === "failed") {
    return palette.error
  }
  if (tone === "repair") {
    return palette.warning
  }
  if (tone === "wait") {
    return palette.info
  }
  return palette.accent
}

/** The host phases of the live runs, each a headline with its plan and its detail lines. */
export function PhaseBlocks(props: {
  phases: readonly RunPhase[]
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { palette, theme } = props
  const cut = (text: string) => truncateLabel(text, props.width - DETAIL_INDENT.length)
  return (
    <For each={props.phases}>
      {(phase) => (
        <box flexDirection="column" marginTop={1}>
          <text truncate={true} wrapMode="none">
            <span {...spanProps(toneColor(phase.tone, palette), TextAttributes.BOLD)}>
              {`${PHASE_MARK} ${phase.headline}`}
            </span>
            <span {...spanProps(theme.text.muted)}>{` · ${phase.plan}`}</span>
          </text>
          <For each={phase.detail}>
            {(line) => <text fg={theme.text.muted}>{`${DETAIL_INDENT}${cut(line)}`}</text>}
          </For>
        </box>
      )}
    </For>
  )
}

/** The share of a cut cause's width its start keeps, so its end, the reason, has the rest. */
const CAUSE_HEAD_SHARE = 3

/** The graphemes of a text, for a cut that never splits one. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/**
 * `cause` fitted to `width` columns by cutting its middle, so both its start and its end (the
 * reason after a long path) stay; the start gets at most 1 / {@link CAUSE_HEAD_SHARE} of the width.
 */
function middleCut(cause: string, width: number): string {
  if (displayWidth(cause) <= width) {
    return cause
  }
  const head = truncateLabel(cause, Math.floor(width / CAUSE_HEAD_SHARE))
  let tail = ""
  for (const { segment } of [...GRAPHEMES.segment(cause)].reverse()) {
    if (displayWidth(head) + displayWidth(segment + tail) > width) {
      break
    }
    tail = segment + tail
  }
  return `${head}${tail}`
}

/**
 * What could not be read while a run is drawn: a failed poll, whose snapshot the view still
 * shows, and each live run whose activity snapshot or stage record could not be read. Each is one
 * line: what failed, then its cause fitted to the rest of the width by {@link middleCut}. Nothing
 * when every read held.
 */
export function ReadFailures(props: {
  error: string
  recordErrors: ReadonlyMap<string, string>
  width: number
  theme: TuiContext["theme"]
}) {
  const lines = () => {
    const records = [...props.recordErrors].map(([plan, cause]) => ({
      what: `makina: ${plan}: `,
      cause,
    }))
    if (props.error === "") {
      return records
    }
    return [{ what: "makina: refresh failed: ", cause: props.error }, ...records]
  }
  const fitted = (failure: { what: string; cause: string }) => {
    const what = truncateLabel(failure.what, props.width)
    return what + middleCut(failure.cause, props.width - displayWidth(what))
  }
  return (
    <For each={lines()}>
      {(failure) => (
        <text fg={props.theme.text.feedback.error.base} wrapMode="none">
          {fitted(failure)}
        </text>
      )}
    </For>
  )
}

/** The newest stage events under their heading; nothing when there are none. */
export function RecentBlock(props: {
  lines: readonly string[]
  width: number
  theme: TuiContext["theme"]
}) {
  const { theme } = props
  return (
    <Show when={props.lines.length > 0}>
      <box flexDirection="column" marginTop={1}>
        <text attributes={TextAttributes.BOLD}>
          {`${RECENT_HEADING} `}
          <span {...spanProps(theme.text.muted, TextAttributes.DIM)}>
            {String(props.lines.length)}
          </span>
        </text>
        <For each={props.lines}>
          {(line) => (
            <text fg={theme.text.muted} wrapMode="none">
              {truncateLabel(line, props.width)}
            </text>
          )}
        </For>
      </box>
    </Show>
  )
}
