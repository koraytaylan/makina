import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { loadCheckpoint, requestStop, runLockIsLive } from "./checkpoint.ts"
import { factoryRunSlugs } from "./dashboard.ts"
import { errorMessage } from "./errorMessage.ts"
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
  const plans = root ? await liveFactoryPlans(root) : []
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
    ? await Promise.allSettled(plans.map((plan) => requestStop(root, plan.slug)))
    : []
  const interruptResults = await Promise.allSettled(
    sessions.map((session) =>
      context.client.session.interrupt({ sessionID: session.id, resume: false }),
    ),
  )
  const outcome = stopOutcome(
    plans.map((plan, index) => ({ label: plan.slug, result: markerResults[index] })),
    sessions.map((session, index) => ({
      label: sessionLabel(session),
      result: interruptResults[index],
    })),
  )
  ignoreRejection(context.ui.toast.show(outcome))
}

/** One stop operation paired with its settled result; a missing result never counts as success. */
interface StopOperation {
  label: string
  result: PromiseSettledResult<unknown> | undefined
}

/**
 * Build the completion toast from per-operation results so it names exactly
 * which runs were asked to stop and which markers or interrupts failed, and
 * why; the title and variant reflect whether everything, something or nothing
 * succeeded.
 */
export function stopOutcome(
  markers: readonly StopOperation[],
  interrupts: readonly StopOperation[],
): { title: string; message: string; variant: "success" | "error" } {
  const requested = markers.filter((marker) => marker.result?.status === "fulfilled")
  const failedMarkers = markers.filter((marker) => marker.result?.status !== "fulfilled")
  const stopped = interrupts.filter((session) => session.result?.status === "fulfilled")
  const failedInterrupts = interrupts.filter((session) => session.result?.status !== "fulfilled")
  const parts = [`${stopped.length} session(s) interrupted immediately`]
  if (requested.length > 0) {
    parts.push(`stop requested for ${requested.map((marker) => marker.label).join(", ")}`)
  }
  for (const marker of failedMarkers) {
    parts.push(`stop marker failed for ${marker.label}: ${failureReason(marker.result)}`)
  }
  for (const session of failedInterrupts) {
    parts.push(`interrupt failed for ${session.label}: ${failureReason(session.result)}`)
  }
  const failures = failedMarkers.length + failedInterrupts.length
  const successes = requested.length + stopped.length
  return {
    title: stopOutcomeTitle(successes, failures),
    message: parts.join("; "),
    variant: failures > 0 ? "error" : "success",
  }
}

function stopOutcomeTitle(successes: number, failures: number): string {
  if (failures === 0) {
    return "Makina stopped"
  }
  return successes === 0 ? "Makina stop failed" : "Makina partially stopped"
}

function failureReason(result: PromiseSettledResult<unknown> | undefined): string {
  return result?.status === "rejected" ? errorMessage(result.reason) : "no result was reported"
}

function sessionLabel(session: { id: string; title?: string }): string {
  const title = session.title?.trim()
  return title ? `${title} (${session.id})` : session.id
}

/** Current session family plus the families that own this repository's live Makina runs. */
async function relevantSessionIDs(
  context: TuiContext,
  root: string | undefined,
  plans: readonly StopPlan[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  const addFamily = (sessionId: string | undefined): void => {
    if (!sessionId) return
    try {
      for (const id of context.data.session.family(sessionId)) ids.add(id)
    } catch {
      ids.add(sessionId)
    }
  }
  const route = context.ui.router.current()
  addFamily(route.type === "session" ? route.sessionID : undefined)
  const checkpoints = await Promise.all(
    plans.map((plan) =>
      root ? loadCheckpoint(root, plan.slug).catch(() => undefined) : Promise.resolve(undefined),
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
  plans: readonly StopPlan[],
): string {
  const markerLine = `Makina stop markers will be written for: ${plans.map(planLabel).join(", ")}`
  if (sessions.length === 0) {
    return markerLine
  }
  const listed = sessions.slice(0, MAX_LISTED_SESSIONS).map((session) => {
    const title = session.title?.trim() ? session.title.trim() : "untitled session"
    return `- ${title} (${session.id})`
  })
  const remaining = sessions.length - listed.length
  const lines = [
    `These ${sessions.length} relevant running session(s) will be stopped immediately:`,
    ...listed,
    ...(remaining > 0 ? [`- and ${remaining} more`] : []),
    ...(plans.length > 0 ? ["", markerLine] : []),
  ]
  return lines.join("\n")
}

function planLabel(plan: StopPlan): string {
  return plan.lockError === undefined
    ? plan.slug
    : `${plan.slug} (lock unverified: ${plan.lockError})`
}

/** The repository whose Makina runs are stoppable; undefined still lets sessions be stopped. */
function stopRoot(context: TuiContext): Promise<string | undefined> {
  return tuiRepositoryRoot(invokingLocation(context).directory)
}

/**
 * A Makina run the kill switch targets. `lockError` records why its lock could
 * not be judged; such a run is still treated as possibly live.
 */
interface StopPlan {
  slug: string
  lockError?: string
}

/**
 * Runs whose lock is live or cannot be judged. Each lock is probed on its own,
 * and a probe failure (corrupt, ownerless or unreadable lock) fails toward
 * stopping, so one bad lock can never keep the kill switch from interrupting
 * the remaining sessions and runs.
 */
async function liveFactoryPlans(root: string): Promise<StopPlan[]> {
  const probed = await Promise.all(
    (await factoryRunSlugs(root)).map(async (slug): Promise<StopPlan | undefined> => {
      try {
        return (await runLockIsLive(root, slug)) ? { slug } : undefined
      } catch (error) {
        return { slug, lockError: errorMessage(error) }
      }
    }),
  )
  return probed.filter((plan): plan is StopPlan => plan !== undefined)
}
