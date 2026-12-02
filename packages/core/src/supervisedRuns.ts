/**
 * What auto mode waits on before it judges the plans: the startup auto-resume passes still
 * in flight in this process, and the supervised runs (a run with its automatic repair) that
 * have not settled. Without them auto mode reads a failed run the pass is about to adopt for
 * repair as a plan to resume, is refused, and reports itself finished while the repair runs.
 */
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { RunEnding } from "./pluginContract.ts"

/** Process-wide state shared by every plugin instance, reloaded modules included. */
interface SupervisedRunRegistry {
  /** Startup auto-resume passes that have not settled. */
  readonly passes: Set<Promise<void>>
  /** How each supervised run ends, by `backgroundRunKey`, until it settles. */
  readonly endings: Map<string, Promise<RunEnding>>
}

function supervisedRunRegistry(): SupervisedRunRegistry {
  return reloadSafeRegistry<SupervisedRunRegistry>("supervised-runs", () => ({
    passes: new Set<Promise<void>>(),
    endings: new Map<string, Promise<RunEnding>>(),
  }))
}

/** Record a startup auto-resume pass until it settles, and return it. */
function trackAutoResumePass(pass: Promise<void>): Promise<void> {
  const { passes } = supervisedRunRegistry()
  passes.add(pass)
  const forget = (): void => {
    passes.delete(pass)
  }
  pass.then(forget, forget)
  return pass
}

/** Whether a startup auto-resume pass is still in flight in this process. */
function autoResumePassPending(): boolean {
  return supervisedRunRegistry().passes.size > 0
}

/** Settle once every startup auto-resume pass in flight now has settled; a pass's failure is its own. */
async function autoResumePassesSettled(): Promise<void> {
  await Promise.allSettled([...supervisedRunRegistry().passes])
}

/** Record how the supervised run of plan `key` ends, until it does. */
function trackRunEnding(key: string, ending: Promise<RunEnding>): void {
  const { endings } = supervisedRunRegistry()
  endings.set(key, ending)
  const forget = (): void => {
    if (endings.get(key) === ending) {
      endings.delete(key)
    }
  }
  ending.then(forget, forget)
}

/** How the unsettled supervised run of plan `key` ends, or undefined when none is under way in this process. */
function runEnding(key: string): Promise<RunEnding> | undefined {
  return supervisedRunRegistry().endings.get(key)
}

export {
  autoResumePassesSettled,
  autoResumePassPending,
  runEnding,
  trackAutoResumePass,
  trackRunEnding,
}
