import { isDeepStrictEqual } from "node:util"
import { LIVE_RUN_STATES, REASON_RUN_STATES } from "@makina/core/dashboardRun.ts"
import { metricsLabel } from "@makina/core/dashboardTaskStatus.ts"
import { RUN_STATE_LABELS, type RunState } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import { type FactoryProgressSnapshot, renderProgress } from "@makina/core/factoryProgress.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { formatRemaining } from "@makina/core/progress.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { useFooterPanel } from "./footerPanel.ts"
import { startFooterPoll } from "./footerPoll.ts"
import { toggleRunPanel } from "./runPanel.ts"
import { invokingLocation } from "./tuiCommand.ts"
import { WorkBand } from "./tuiNowBand.tsx"
import { leftClickProps } from "./tuiPress.ts"

/** Phases that need attention without being a failure: stop requested, stopped, interrupted or unverifiable. */
const WARNING_PHASES: ReadonlySet<RunState> = new Set([
  "stopping",
  "stopped",
  "interrupted",
  "unverified",
])

type Color = RGBA | string

/** Host feedback colors for footer states that must not look like healthy progress. */
interface ProgressPalette {
  error: Color
  warning: Color
  success: Color
  info: Color
}

/**
 * Pick the footer color for a run: failure, attention, completion and a run in review (calm, its
 * request awaiting a merge) use feedback colors and live work the accent, except that live counts
 * read from an unreadable plan record need attention rather than looking healthy.
 */
function progressColor(
  progress: Pick<FactoryProgressSnapshot, "phase" | "readError" | "checkpointErrors">,
  accent: Color,
  palette: ProgressPalette,
): Color {
  if (progress.phase === "failed") {
    return palette.error
  }
  if (progress.phase === "landed") {
    return palette.success
  }
  if (
    WARNING_PHASES.has(progress.phase) ||
    progress.readError !== undefined ||
    progress.checkpointErrors !== undefined
  ) {
    return palette.warning
  }
  if (progress.phase === "review") {
    return palette.info
  }
  return accent
}

/**
 * Poll local session-owned state without letting overlapping or obsolete reads replace the display.
 * A read that fails keeps the last snapshot and records the failure's plain cause, since state that
 * cannot be read may belong to a live run; only a completed read finds no run.
 */
function useFactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const [progress, setProgress] = createSignal<FactoryProgressSnapshot | undefined>(undefined, {
    equals: isDeepStrictEqual,
  })
  const [unreadable, setUnreadable] = createSignal<string>()
  const [workState, setWorkState] = createSignal<
    { readonly view: NowView; readonly scope: string } | undefined
  >(undefined, { equals: isDeepStrictEqual })
  const work = () => workState()?.view
  const workScope = () => workState()?.scope

  createEffect(() => {
    const { sessionId } = props
    setProgress(undefined)
    setUnreadable(undefined)
    setWorkState(undefined)
    if (!sessionId) {
      return
    }
    const directory =
      props.context.data.session.get(sessionId)?.location.directory ??
      invokingLocation(props.context).directory
    onCleanup(
      startFooterPoll(directory, sessionId, {
        progress: (next, cause) => {
          setUnreadable(cause)
          if (cause === undefined) {
            setProgress(next)
          }
        },
        work: (view, scope) => {
          if (view === undefined) {
            setWorkState(undefined)
            return
          }
          setWorkState({ view, scope: scope ?? directory })
        },
      }),
    )
  })
  return { progress, unreadable, work, workScope }
}

/** The footer's progress bar for a session's run, or the Now view's band while none is read; its looks at the view open the wide run panel. */
function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const { progress, unreadable, work, workScope } = useFactoryProgress(props)
  const palette = (): ProgressPalette => ({
    error: props.context.theme.text.feedback.error.base,
    warning: props.context.theme.text.feedback.warning.base,
    success: props.context.theme.text.feedback.success.base,
    info: props.context.theme.text.feedback.info.base,
  })

  useFooterPanel(props, progress, work, workScope)

  return (
    <Show
      when={progress()}
      fallback={
        <Show
          when={unreadable()}
          fallback={
            <Show when={work()?.band}>
              {(band) => (
                <WorkBand
                  band={band()}
                  context={props.context}
                  onTogglePanel={() => toggleRunPanel(props.context)}
                />
              )}
            </Show>
          }
        >
          {(cause) => (
            <box paddingX={1}>
              <text fg={palette().warning}>
                {`makina: run state unreadable: ${truncateReason(cause())}`}
              </text>
            </box>
          )}
        </Show>
      }
    >
      {(value) => (
        <TaskProgressBar
          progress={value()}
          unreadable={unreadable()}
          accent={props.context.theme.hue.accent[400]}
          palette={palette()}
          onTogglePanel={() => toggleRunPanel(props.context)}
        />
      )}
    </Show>
  )
}

/**
 * Render current progress with a lifecycle label for stop and terminal states, colored by
 * phase. `unreadable` marks the snapshot as the last one read, in the warning color. With
 * `onTogglePanel` a left click on the bar toggles the run panel.
 */
function TaskProgressBar(props: {
  progress: FactoryProgressSnapshot
  unreadable?: string | undefined
  accent: Color
  palette: ProgressPalette
  onTogglePanel?: () => void
}) {
  return (
    <box flexDirection="row" paddingX={1} {...leftClickProps(props.onTogglePanel)}>
      <Show
        when={props.unreadable}
        fallback={
          <text fg={progressColor(props.progress, props.accent, props.palette)}>
            {progressLabel(props.progress)}
          </text>
        }
      >
        {(cause) => (
          <text fg={props.palette.warning}>
            {`${progressLabel(props.progress)} · state unreadable: ${truncateReason(cause())}`}
          </text>
        )}
      </Show>
    </box>
  )
}

function progressLabel(progress: FactoryProgressSnapshot): string {
  // Once every task is accepted, the same bar tracks the integration work that remains.
  let activity: FactoryProgressSnapshot["activity"]
  let counts = progress.slug
  if (progress.completed !== undefined) {
    if (progress.completed >= progress.total) {
      ;({ activity } = progress)
    }
    counts = renderProgress(activity ?? progress)
  }
  const parts = [counts]
  const metrics = metricsLabel(progress)
  if (metrics) {
    parts.push(metrics)
  }
  // Once counts are available, live phases can let the bar show the work in progress.
  if (progress.completed === undefined || !LIVE_RUN_STATES.has(progress.phase)) {
    parts.push(RUN_STATE_LABELS[progress.phase])
  }
  if (activity) {
    parts.push(formatRemaining(activity))
  }
  if (progress.reason && REASON_RUN_STATES.has(progress.phase)) {
    parts.push(truncateReason(progress.reason))
  }
  let label = parts.join(" · ") + checkpointWarning(progress.checkpointErrors)
  if (progress.readError !== undefined) {
    label += ` · unreadable: ${truncateReason(progress.readError)}`
  }
  return label
}

function checkpointWarning(errors: FactoryProgressSnapshot["checkpointErrors"]): string {
  if (!errors) {
    return ""
  }
  return ` · checkpoint unreadable: ${truncateReason(errors.join("; "))}`
}

export { FactoryProgress, TaskProgressBar }
