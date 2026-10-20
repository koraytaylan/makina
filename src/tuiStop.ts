import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { loadCheckpoint, requestStop, runLockIsLive } from "./checkpoint.ts"
import { ignoreRejection } from "./noop.ts"
import { invokingLocation, makinaCommand, tuiRepositoryRoot } from "./tuiCommand.ts"

const MAX_LISTED_SESSIONS = 20

/**
 * TUI-only kill switch: confirm, then immediately interrupt the running
 * sessions of the current session family plus the families that own live
 * Makina runs in this repository, after writing those runs' stop markers.
 * Unrelated sessions are never interrupted.
 */
export function registerStopCommand(context: TuiContext): void {
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      makinaCommand(context, {
        id: "makina.stop",
        title: "Makina stop relevant sessions and runs",
        slash: "makina-stop",
        failureTitle: "Makina stop failed",
        run: runStop,
      }),
    ],
  }))
}

async function runStop(context: TuiContext): Promise<void> {
  const root = await stopRoot(context)
  const plans = root ? await liveFactorySlugs(root) : []
  const relevant = await relevantSessionIDs(context, root, plans)
  const sessions = context.data.session
    .list()
    .filter((session) => relevant.has(session.id))
    .filter((session) => context.data.session.status(session.id) === "running")
  if (sessions.length === 0 && plans.length === 0) {
    ignoreRejection(
      context.ui.toast.show({
        message: "Nothing relevant is running; no sessions or Makina runs were stopped",
        variant: "info",
      }),
    )
    return
  }
  const confirmed = await context.ui.dialog.confirm({
    title: stopTitle(sessions.length, plans.length),
    message: stopMessage(sessions, plans),
    label: { confirm: "Stop immediately", cancel: "Cancel" },
  })
  if (!confirmed) {
    ignoreRejection(
      context.ui.toast.show({ message: "Cancelled — nothing was stopped", variant: "info" }),
    )
    return
  }
  // Write Makina stop markers first so the factory records a stopped run instead
  // of interpreting the interrupted role turn as a retryable failure.
  const markerResults = root
    ? await Promise.allSettled(plans.map((slug) => requestStop(root, slug)))
    : []
  const markerFailed = markerResults.filter((result) => result.status === "rejected").length
  const results = await Promise.allSettled(
    sessions.map((session) =>
      context.client.session.interrupt({ sessionID: session.id, resume: false }),
    ),
  )
  const stopped = results.filter((result) => result.status === "fulfilled").length
  const failed = results.length - stopped
  ignoreRejection(
    context.ui.toast.show({
      title: "Sessions stopped",
      message: `${stopped} session(s) interrupted immediately${plans.length - markerFailed > 0 ? `; stop requested for ${plans.join(", ")}` : ""}${failed + markerFailed > 0 ? `; ${failed + markerFailed} operation(s) could not complete` : ""}`,
      variant: failed + markerFailed > 0 ? "error" : "success",
    }),
  )
}

/** Current session family plus the families that own this repository's live Makina runs. */
async function relevantSessionIDs(
  context: TuiContext,
  root: string | undefined,
  plans: readonly string[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  const addFamily = (sessionID: string | undefined): void => {
    if (!sessionID) return
    try {
      for (const id of context.data.session.family(sessionID)) ids.add(id)
    } catch {
      ids.add(sessionID)
    }
  }
  const route = context.ui.router.current()
  addFamily(route.type === "session" ? route.sessionID : undefined)
  const checkpoints = await Promise.all(
    plans.map((slug) =>
      root ? loadCheckpoint(root, slug).catch(() => undefined) : Promise.resolve(undefined),
    ),
  )
  for (const checkpoint of checkpoints) addFamily(checkpoint?.invokingSessionID)
  return ids
}

/** Confirm title naming the scope: relevant running sessions, or only Makina runs. */
function stopTitle(sessions: number, plans: number): string {
  if (sessions === 0) {
    return `Stop ${plans} Makina run(s)?`
  }
  return `Stop ${sessions} relevant running session(s)?`
}

function stopMessage(
  sessions: readonly { id: string; title?: string }[],
  plans: readonly string[],
): string {
  if (sessions.length === 0) return `Makina stop markers will be written for: ${plans.join(", ")}`
  const listed = sessions.slice(0, MAX_LISTED_SESSIONS).map((session) => {
    const title = session.title?.trim() ? session.title.trim() : "untitled session"
    return `- ${title} (${session.id})`
  })
  const remaining = sessions.length - listed.length
  const lines = [
    `These ${sessions.length} relevant running session(s) will be stopped immediately:`,
    ...listed,
    ...(remaining > 0 ? [`- and ${remaining} more`] : []),
    ...(plans.length > 0
      ? ["", `Makina stop markers will be written for: ${plans.join(", ")}`]
      : []),
  ]
  return lines.join("\n")
}

/** The repository whose Makina runs are stoppable; undefined still lets sessions be stopped. */
function stopRoot(context: TuiContext): Promise<string | undefined> {
  return tuiRepositoryRoot(invokingLocation(context).directory)
}

async function liveFactorySlugs(root: string): Promise<string[]> {
  const entries = await readdir(join(root, ".makina", "factory"), {
    withFileTypes: true,
  }).catch(() => [])
  return (
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => ((await runLockIsLive(root, entry.name)) ? entry.name : undefined)),
    )
  ).filter((slug): slug is string => slug !== undefined)
}
