/**
 * The host phase part of the OpenCode run view: one block per live run that is not
 * working a task, naming what the host is doing (its final plan gates, an automatic
 * repair, a start or a stop) and, for a repair, the blocker being repaired; and the
 * list of the newest stage events.
 */

import { truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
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
