import { runIsStoppable } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { tryRepositoryRoot } from "@makina/core/gitRepository.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { stopNamedOperations } from "@makina/core/operationStop.ts"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"

/** The host location a TUI command acts on. */
type TuiLocation = ReturnType<TuiContext["data"]["location"]["default"]>

/** Palette and slash entry for one Makina TUI command whose failure becomes an error toast. */
export interface MakinaCommandSpec {
  /** Stable keymap command id. */
  id: string
  /** Palette and keyboard-help title. */
  title: string
  /** Slash-completion name, without the leading slash. */
  slash: string
  /** Whether the slash command keeps what is typed after its name and passes it to `run`. */
  arguments?: boolean
  /** Toast title shown when `run` rejects. */
  failureTitle: string
  /** The command body; its rejection is reported, never left unhandled. */
  run: (context: TuiContext, input?: string) => Promise<void>
}

/**
 * Build a Makina palette and slash command. The body runs in the background so
 * dispatch never blocks, and any rejection is shown as an error toast titled
 * `failureTitle`.
 */
export function makinaCommand(context: TuiContext, spec: MakinaCommandSpec): KeymapCommand {
  return {
    id: spec.id,
    title: spec.title,
    group: "Makina",
    palette: true,
    slash: { name: spec.slash, ...(spec.arguments && { arguments: true as const }) },
    run: (input) => {
      ignoreRejection(
        spec.run(context, input).catch((error: unknown) => {
          context.ui.toast.show({
            title: spec.failureTitle,
            message: errorMessage(error),
            variant: "error",
          })
        }),
      )
    },
  }
}

/**
 * Register Makina commands as one global keymap layer, each built with
 * {@link makinaCommand} so every entry shares the group, palette and slash
 * shape and reports a rejected body as an error toast.
 */
export function registerMakinaCommands(
  context: TuiContext,
  specs: readonly MakinaCommandSpec[],
): void {
  context.keymap.layer(() => ({
    mode: "global",
    commands: specs.map((spec) => makinaCommand(context, spec)),
  }))
}

function activeSessionLocation(
  context: Partial<Pick<TuiContext, "ui" | "data">>,
): TuiLocation | undefined {
  const route = context.ui?.router?.current?.()
  if (route?.type !== "session") {
    return undefined
  }
  return context.data?.session?.get?.(route.sessionID)?.location
}

/** Tell the user a settings dialog was cancelled before anything was written. */
export function showCancelledToast(context: TuiContext): void {
  context.ui.toast.show({ message: "Cancelled — nothing written", variant: "info" })
}

/** The active session's location in multi-repo workspaces, else the host default or attached location. */
export function invokingLocation(context: TuiContext): TuiLocation {
  return activeSessionLocation(context) ?? context.location ?? context.data.location.default()
}

/**
 * How long a toast stays visible so its message can be read, shared by the
 * Makina TUI toasts that carry a reason or summary (refusals, written settings).
 */
export const READABLE_TOAST_DURATION_MS = 6000

/** Registry name of the dashboard's run requests being admitted, shared by every reloaded instance. */
export const RUN_ADMISSIONS_REGISTRY = "dashboard-run-admissions"

/**
 * The checkout root a settings command acts on, or undefined after one refusal
 * toast titled `refusalTitle` when the invoking location is not inside a Git
 * repository. Callers stop on undefined before reading or writing anything.
 */
export async function requireRepositoryRoot(
  context: TuiContext,
  refusalTitle: string,
): Promise<string | undefined> {
  const { directory } = invokingLocation(context)
  const root = await tryRepositoryRoot(directory)
  if (root === undefined) {
    context.ui.toast.show({
      title: refusalTitle,
      message: `${directory} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
  }
  return root
}

/** Both dashboard surfaces write a confirmed stop immediately, even during a chat turn. */
export async function stopDashboardPlan(
  context: TuiContext,
  root: string,
  slug: string,
): Promise<boolean> {
  try {
    await requestStop(root, slug, "dashboard")
  } catch (cause) {
    // A repair of a planning batch, or one that holds no run, is stopped by its own name.
    const operations = await stopNamedOperations(root, slug)
    if (operations.length > 0) {
      context.ui.toast.show({
        title: "Stop requested",
        message: `${operations.join(", ")} interrupts active work, then stops.`,
        variant: "info",
      })
      return true
    }
    // Like /makina-stop, only a re-probe proving the run is gone turns a failed
    // request into "already finished"; an indeterminate probe never hides it.
    if (await runIsStoppable(root, slug)) {
      context.ui.toast.show({
        title: "Could not request stop",
        message: errorMessage(cause),
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      })
      return false
    }
    context.ui.toast.show({
      title: "Nothing to stop",
      message: `${slug} already finished; nothing to stop.`,
      variant: "info",
    })
    return false
  }
  context.ui.toast.show({
    title: "Stop requested",
    message: `${slug} interrupts active work, then stops.`,
    variant: "info",
  })
  return true
}

/** Time allowed for Git to resolve a session checkout before a poll retries. */
const CHECKOUT_LOOKUP_TIMEOUT_MS = 5000

/**
 * Caches a confirmed checkout root per session directory. A failed or non-repository lookup
 * is retried on the next poll, and a stale lookup cannot clear a newer one.
 */
export function createCachedRootResolver() {
  let cachedDir: string | undefined
  let cachedRoot: Promise<string> | undefined
  const resolve = (dir: string): Promise<string> => {
    if (cachedRoot === undefined || dir !== cachedDir) {
      cachedDir = dir
      const clear = (): void => {
        if (cachedRoot === pending) {
          cachedRoot = undefined
        }
      }
      const pending = tryRepositoryRoot(dir, {
        strict: true,
        timeoutMs: CHECKOUT_LOOKUP_TIMEOUT_MS,
      }).then(
        (root) => {
          if (root === undefined) {
            clear()
          }
          return root ?? dir
        },
        (cause: unknown) => {
          clear()
          throw cause
        },
      )
      cachedRoot = pending
    }
    return cachedRoot
  }
  const reset = (): void => {
    cachedDir = undefined
    cachedRoot = undefined
  }
  return { resolve, reset }
}
