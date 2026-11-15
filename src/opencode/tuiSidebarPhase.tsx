/**
 * The host phase part of the OpenCode run view: one block per live run that is not
 * working a task, naming what the host is doing (its final plan gates, an automatic
 * repair, a start or a stop) and, for a repair, the blocker being repaired.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { For } from "solid-js"
import { truncateLabel } from "../dashboardWaveLabels.ts"
import type { RunPhase, RunPhaseTone } from "./runPhase.ts"
import { type SidebarPalette, spanProps } from "./taskStageDraw.ts"

/** The mark before a phase's headline. */
const PHASE_MARK = "◆"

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
