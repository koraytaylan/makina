import { checkoutRoot } from "@makina/core/dashboard.ts"
import { LIVE_RUN_STATES, REASON_RUN_STATES } from "@makina/core/dashboardRun.ts"
import { metricsLabel } from "@makina/core/dashboardTaskStatus.ts"
import { RUN_STATE_LABELS, type RunState } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import { plainFailureCause } from "@makina/core/errorMessage.ts"
import {
  type FactoryProgressSnapshot,
  loadFactoryProgress,
  renderProgress,
} from "@makina/core/factoryProgress.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { formatRemaining } from "@makina/core/progress.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js"
import {
  forgetRunPanelClosedInSession,
  openRunPanelForLiveRun,
  restoreRunPanel,
  runPanelIsOpen,
  toggleRunPanel,
} from "./runPanel.ts"
import { invokingLocation } from "./tuiCommand.ts"
import { leftClickProps } from "./tuiPress.ts"

const REFRESH_INTERVAL_MS = 1000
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
  progress: Pick<FactoryProgressSnapshot, "phase" | "readError">,
  accent: Color,
  palette: ProgressPalette,
): Color {
  if (progress.phase === "failed") {
    return palette.error
  }
  if (progress.phase === "landed") {
    return palette.success
  }
  if (WARNING_PHASES.has(progress.phase) || progress.readError !== undefined) {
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
  const [progress, setProgress] = createSignal<FactoryProgressSnapshot>()
  const [unreadable, setUnreadable] = createSignal<string>()

  createEffect(() => {
    const { sessionId } = props
    let choice: ReturnType<typeof props.context.data.session.get> | undefined
    if (sessionId) {
      choice = props.context.data.session.get(sessionId)
    } else {
      choice = undefined
    }
    const session = choice
    const directory = session?.location.directory ?? invokingLocation(props.context).directory
    let disposed = false
    let loading = false
    setProgress(undefined)
    setUnreadable(undefined)
    if (!sessionId) {
      return
    }

    const publish = (next: FactoryProgressSnapshot | undefined, cause?: string): void => {
      if (disposed) {
        return
      }
      setUnreadable(cause)
      if (cause === undefined) {
        setProgress(next)
      }
    }
    // Run state lives under the checkout root even when the session opened a subdirectory;
    // resolve it once per session/directory, keeping the raw path outside a repository.
    let root: Promise<string> | undefined
    const refresh = async (): Promise<void> => {
      if (loading || disposed) {
        return
      }
      loading = true
      try {
        root ??= checkoutRoot(directory).catch(() => directory)
        publish(await loadFactoryProgress(await root, sessionId))
      } catch (error) {
        publish(undefined, plainFailureCause(error))
      } finally {
        loading = false
      }
    }
    ignoreRejection(refresh())
    const timer = setInterval(() => ignoreRejection(refresh()), REFRESH_INTERVAL_MS)
    onCleanup(() => {
      disposed = true
      clearInterval(timer)
    })
  })
  return { progress, unreadable }
}

/** The footer's progress bar for a session's run, which opens the wide run panel on the run's first live poll. */
function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const { progress, unreadable } = useFactoryProgress(props)
  const palette = (): ProgressPalette => ({
    error: props.context.theme.text.feedback.error.base,
    warning: props.context.theme.text.feedback.warning.base,
    success: props.context.theme.text.feedback.success.base,
    info: props.context.theme.text.feedback.info.base,
  })

  // A run's first live poll opens the wide run panel; what follows is the person's to toggle.
  // A session shown again after the host closed the panel on leaving it gets it back first.
  createEffect(() => {
    const run = progress()
    const { sessionId } = props
    if (run && sessionId) {
      untrack(() => {
        restoreRunPanel(props.context, sessionId, run)
        openRunPanelForLiveRun(props.context, sessionId, run)
      })
    }
  })

  createEffect((wasOpen: boolean) => {
    const open = runPanelIsOpen(props.context)
    const { sessionId } = props
    if (wasOpen && !open && sessionId) {
      untrack(() => forgetRunPanelClosedInSession(props.context, sessionId))
    }
    return open
  }, false)

  return (
    <Show
      when={progress()}
      fallback={
        <Show when={unreadable()}>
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
  let choice2: NonNullable<FactoryProgressSnapshot["activity"]> | undefined
  if (progress.activity && progress.completed >= progress.total) {
    choice2 = progress.activity
  } else {
    choice2 = undefined
  }
  const activity = choice2
  const counts = renderProgress(activity ?? progress)
  let remaining: string
  if (activity) {
    remaining = ` · ${formatRemaining(activity)}`
  } else {
    remaining = ""
  }
  // Live phases carry no suffix; the bar itself shows the work in progress.
  let stage: string
  if (LIVE_RUN_STATES.has(progress.phase)) {
    stage = ""
  } else {
    stage = ` · ${RUN_STATE_LABELS[progress.phase]}`
  }
  let reason: string
  if (progress.reason && REASON_RUN_STATES.has(progress.phase)) {
    reason = ` · ${truncateReason(progress.reason)}`
  } else {
    reason = ""
  }
  // Counts from an unreadable plan record are qualified in every phase.
  let unreadable: string
  if (progress.readError === undefined) {
    unreadable = ""
  } else {
    unreadable = ` · unreadable: ${truncateReason(progress.readError)}`
  }
  const metrics = metricsLabel(progress)
  let choice3: string
  if (metrics === "") {
    choice3 = ""
  } else {
    choice3 = ` · ${metrics}`
  }
  return `${counts}${choice3}${stage}${remaining}${reason}${unreadable}`
}

export { FactoryProgress, TaskProgressBar }
