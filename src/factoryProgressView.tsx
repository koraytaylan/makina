// biome-ignore-all lint/correctness/useQwikValidLexicalScope: This component uses Solid, not Qwik.
// biome-ignore-all lint/suspicious/noUnknownAttribute: OpenTUI supplies custom JSX intrinsics and props.

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { loadFactoryProgress, renderTaskProgress } from "./factoryProgress.ts"

const REFRESH_INTERVAL_MS = 1000

function FactoryProgress(props: { context: TuiContext; sessionId?: string }) {
  const [progress, setProgress] = createSignal<Awaited<ReturnType<typeof loadFactoryProgress>>>()
  let loading = false

  const refresh = async (): Promise<void> => {
    if (!props.sessionId || loading) {
      setProgress(undefined)
      return
    }
    loading = true
    try {
      const session = props.context.data.session.get(props.sessionId)
      const root =
        session?.location.directory ??
        props.context.location?.directory ??
        props.context.data.location.default().directory
      setProgress(await loadFactoryProgress(root, props.sessionId))
    } catch {
      setProgress(undefined)
    } finally {
      loading = false
    }
  }

  onMount(() => {
    refresh().catch(() => undefined)
    const timer = setInterval(() => refresh().catch(() => undefined), REFRESH_INTERVAL_MS)
    onCleanup(() => clearInterval(timer))
  })

  return (
    <Show when={progress()}>
      {(value) => (
        <box paddingX={1}>
          <text fg={props.context.theme.hue.accent[400]}>{progressLabel(value())}</text>
        </box>
      )}
    </Show>
  )
}

function progressLabel(
  progress: NonNullable<Awaited<ReturnType<typeof loadFactoryProgress>>>,
): string {
  let stage = ""
  if (progress.phase === "integrating") {
    stage = " · integration review"
  }
  return `Makina ${renderTaskProgress(progress)}${stage}`
}

export { FactoryProgress }
