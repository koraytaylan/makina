import type { KeymapCommand } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"

/** The host location a TUI command acts on. */
export type TuiLocation = ReturnType<TuiContext["data"]["location"]["default"]>

/** Palette and slash entry for one Makina TUI command whose failure becomes an error toast. */
export interface MakinaCommandSpec {
  /** Stable keymap command id. */
  id: string
  /** Palette and keyboard-help title. */
  title: string
  /** Slash-completion name, without the leading slash. */
  slash: string
  /** Toast title shown when `run` rejects. */
  failureTitle: string
  /** The command body; its rejection is reported, never left unhandled. */
  run: (context: TuiContext) => Promise<void>
}

/**
 * Build a Makina palette and slash command. The body runs in the background so
 * dispatch never blocks, and any rejection is shown as an error toast titled
 * `failureTitle`; a failing toast is itself ignored rather than unhandled.
 */
export function makinaCommand(context: TuiContext, spec: MakinaCommandSpec): KeymapCommand {
  return {
    id: spec.id,
    title: spec.title,
    group: "Makina",
    palette: true,
    slash: { name: spec.slash },
    run: () => {
      ignoreRejection(
        spec.run(context).catch((error: unknown) => {
          ignoreRejection(
            context.ui.toast.show({
              title: spec.failureTitle,
              message: errorMessage(error),
              variant: "error",
            }),
          )
        }),
      )
    },
  }
}

/** Tell the user a settings dialog was cancelled before anything was written; a failing toast is ignored. */
export function showCancelledToast(context: TuiContext): void {
  ignoreRejection(
    context.ui.toast.show({ message: "Cancelled — nothing written", variant: "info" }),
  )
}

/** The location a TUI command was invoked from, or the host default when none is attached. */
export function invokingLocation(context: TuiContext): TuiLocation {
  return context.location ?? context.data.location.default()
}
