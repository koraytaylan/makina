import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { FactoryProgress as FactoryProgressInfo } from "./factoryProgress.ts"
import { loadFactoryProgress, renderProgress } from "./factoryProgress.ts"
import { formatRemaining } from "./progress.ts"

const REFRESH_INTERVAL_MS = 1000
const PROGRESS_REASON_LIMIT = 80

/** Poll local session-owned state without letting overlapping or obsolete reads replace the display. */
function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const [progress, setProgress] = createSignal<Awaited<ReturnType<typeof loadFactoryProgress>>>()
  let generation = 0

  createEffect(() => {
    const current = ++generation
    const sessionId = props.sessionId
    const session = sessionId ? props.context.data.session.get(sessionId) : undefined
    const root =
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
    const refresh = async (): Promise<void> => {
      if (loading || disposed) return
      loading = true
      try {
        publish(await loadFactoryProgress(root, sessionId))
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
        <TaskProgressBar progress={value()} accent={props.context.theme.hue.accent[400]} />
      )}
    </Show>
  )
}

/** Render current progress with a lifecycle label for stop and terminal states. */
function TaskProgressBar(props: { progress: FactoryProgressInfo; accent: RGBA | string }) {
  return (
    <box paddingX={1}>
      <text fg={props.accent}>{progressLabel(props.progress)}</text>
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
  const labels: Partial<Record<FactoryProgressInfo["phase"], string>> = {
    stopping: " · stopping",
    stopped: " · stopped",
    failed: " · failed",
    landed: " · landed",
    interrupted: " · interrupted",
  }
  const stage = labels[progress.phase] ?? ""
  const reason =
    progress.reason && ["stopped", "failed", "interrupted"].includes(progress.phase)
      ? ` · ${progress.reason.slice(0, PROGRESS_REASON_LIMIT)}`
      : ""
  return `${counts}${stage}${remaining}${reason}`
}

export { FactoryProgress, TaskProgressBar }
