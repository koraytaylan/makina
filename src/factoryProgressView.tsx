import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { checkoutRoot, RUN_STATE_LABELS, type RunState } from "./dashboard.ts"
import { truncateReason } from "./dashboardWaves.ts"
import type { FactoryProgress as FactoryProgressInfo } from "./factoryProgress.ts"
import { loadFactoryProgress, renderProgress } from "./factoryProgress.ts"
import { formatRemaining } from "./progress.ts"

const REFRESH_INTERVAL_MS = 1000
/** Live phases carry no suffix; the bar itself shows the work in progress. */
const UNLABELLED_PHASES: ReadonlySet<RunState> = new Set(["running", "integrating"])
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

/** Pick the footer color for a phase: failure, attention and completion use feedback colors, live work the accent. */
function progressColor(phase: RunState, accent: Color, palette?: ProgressPalette): Color {
  if (!palette) {
    return accent
  }
  if (phase === "failed") {
    return palette.error
  }
  if (phase === "landed") {
    return palette.success
  }
  return WARNING_PHASES.has(phase) ? palette.warning : accent
}

/** Poll local session-owned state without letting overlapping or obsolete reads replace the display. */
function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const [progress, setProgress] = createSignal<Awaited<ReturnType<typeof loadFactoryProgress>>>()
  let generation = 0

  createEffect(() => {
    const current = ++generation
    const sessionId = props.sessionId
    const session = sessionId ? props.context.data.session.get(sessionId) : undefined
    const directory =
      session?.location.directory ??
      props.context.location?.directory ??
      props.context.data.location.default().directory
    let disposed = false
    let loading = false
    setProgress(undefined)
    if (!sessionId) return

    const publish = (next: FactoryProgressInfo | undefined): void => {
      if (!disposed && current === generation) setProgress(next)
    }
    // Run state lives under the checkout root even when the session opened a subdirectory;
    // resolve it once per session/directory, keeping the raw path outside a repository.
    let root: Promise<string> | undefined
    const refresh = async (): Promise<void> => {
      if (loading || disposed) return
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
    refresh().catch(() => undefined)
    const timer = setInterval(() => refresh().catch(() => undefined), REFRESH_INTERVAL_MS)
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
 * colored by phase when a feedback palette is supplied.
 */
function TaskProgressBar(props: {
  progress: FactoryProgressInfo
  accent: Color
  palette?: ProgressPalette
}) {
  return (
    <box paddingX={1}>
      <text fg={progressColor(props.progress.phase, props.accent, props.palette)}>
        {progressLabel(props.progress)}
      </text>
    </box>
  )
}

function progressLabel(
  progress: NonNullable<Awaited<ReturnType<typeof loadFactoryProgress>>>,
): string {
  // Once every task is accepted, the same bar tracks the integration work that remains.
  const activity =
    progress.activity && progress.completed >= progress.total ? progress.activity : undefined
  const counts = renderProgress(activity ?? progress)
  const remaining = activity ? ` · ${formatRemaining(activity)}` : ""
  const stage = UNLABELLED_PHASES.has(progress.phase)
    ? ""
    : ` · ${RUN_STATE_LABELS[progress.phase]}`
  const reason =
    progress.reason && REASON_PHASES.has(progress.phase)
      ? ` · ${truncateReason(progress.reason)}`
      : ""
  return `${counts}${stage}${remaining}${reason}`
}

export { FactoryProgress, TaskProgressBar }
