import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { checkoutRoot, LIVE_RUN_STATES, RUN_STATE_LABELS, type RunState } from "../dashboard.ts"
import { metricsLabel } from "../dashboardTaskStatus.ts"
import { truncateReason } from "../dashboardWaves.ts"
import {
  type FactoryProgressSnapshot,
  loadFactoryProgress,
  renderProgress,
} from "../factoryProgress.ts"
import { ignoreRejection } from "../noop.ts"
import { formatRemaining } from "../progress.ts"
import { invokingLocation } from "./tuiCommand.ts"

const REFRESH_INTERVAL_MS = 1000
/** Phases whose footer names the cause, so a stopped or unverifiable run is never unexplained. */
const REASON_PHASES: ReadonlySet<RunState> = new Set([
  "stopped",
  "failed",
  "interrupted",
  "unverified",
])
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
}

/**
 * Pick the footer color for a run: failure, attention and completion use
 * feedback colors and live work the accent, except that live counts read from
 * an unreadable plan record need attention rather than looking healthy.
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
  return accent
}

/** Poll local session-owned state without letting overlapping or obsolete reads replace the display. */
function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const [progress, setProgress] = createSignal<FactoryProgressSnapshot>()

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
    if (!sessionId) {
      return
    }

    const publish = (next: FactoryProgressSnapshot | undefined): void => {
      if (!disposed) {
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
      } catch {
        publish(undefined)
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

  return (
    <Show when={progress()}>
      {(value) => (
        <TaskProgressBar
          progress={value()}
          accent={props.context.theme.hue.accent[400]}
          palette={{
            error: props.context.theme.text.feedback.error.base,
            warning: props.context.theme.text.feedback.warning.base,
            success: props.context.theme.text.feedback.success.base,
          }}
        />
      )}
    </Show>
  )
}

/**
 * Render current progress with a lifecycle label for stop and terminal states,
 * colored by phase.
 */
function TaskProgressBar(props: {
  progress: FactoryProgressSnapshot
  accent: Color
  palette: ProgressPalette
}) {
  return (
    <box paddingX={1}>
      <text fg={progressColor(props.progress, props.accent, props.palette)}>
        {progressLabel(props.progress)}
      </text>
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
  if (progress.reason && REASON_PHASES.has(progress.phase)) {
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
