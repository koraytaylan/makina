/**
 * Host-owned registry for implementation runs that outlive the tool call that
 * started them. A run keeps its lock and role sessions until it settles; the
 * plugin aborts and drains these runs only when it unloads.
 */
import { noop } from "./noop.ts"

interface BackgroundRun {
  controller: AbortController
  outcome: Promise<string>
}

const active = new Map<string, BackgroundRun>()
const outcomes = new Map<string, Promise<string>>()

/** Stable key for one repository plan, independent of the invoking session. */
export function backgroundRunKey(root: string, slug: string): string {
  return `${root}\u0000${slug}`
}

/** Track a started run so plugin unload can abort it and tests can await its outcome. */
export function trackBackgroundRun(
  key: string,
  controller: AbortController,
  outcome: Promise<string>,
): void {
  active.set(key, { controller, outcome })
  outcomes.set(key, outcome)
  const settle = (): void => {
    if (active.get(key)?.outcome === outcome) active.delete(key)
  }
  outcome.then(settle, settle).catch(noop)
}

/** Last started outcome for a plan, retained after settlement for deterministic observation. */
export function backgroundRunOutcome(key: string): Promise<string> | undefined {
  return outcomes.get(key)
}

/** Abort every active run at a safe boundary; role sessions observe the shared signal. */
export function abortBackgroundRuns(reason = "plugin unloaded"): void {
  for (const run of active.values()) run.controller.abort(new Error(reason))
}

/** Await every active run after interrupting role sessions; locks release in their finally blocks. */
export async function drainBackgroundRuns(): Promise<void> {
  const pending = [...active.values()].map((run) => run.outcome)
  await Promise.allSettled(pending)
  active.clear()
  outcomes.clear()
}
