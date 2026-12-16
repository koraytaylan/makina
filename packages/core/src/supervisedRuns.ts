/**
 * What auto mode waits on before it judges the plans: the startup auto-resume passes still
 * in flight in this process, and the supervised runs (a run with its automatic repair) that
 * have not settled. Without them auto mode reads a failed run the pass is about to adopt for
 * repair as a plan to resume, is refused, and reports itself finished while the repair runs.
 */
import { realpath } from "node:fs/promises"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { RunEnding } from "./pluginContract.ts"
import { forEachSequentially } from "./sequential.ts"
import { repositoryIdentity } from "./stateHome.ts"

/** Process-wide state shared by every plugin instance, reloaded modules included. */
interface SupervisedRunRegistry {
  /** Startup auto-resume passes that have not settled. */
  readonly passes: Set<Promise<void>>
  /** Older loads share the pass set but supply no directory, so their passes still hold every mode. */
  directories?: WeakMap<Promise<void>, string>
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
function trackAutoResumePass(pass: Promise<void>, directory: string | undefined): Promise<void> {
  const registry = supervisedRunRegistry()
  if (directory !== undefined) {
    registry.directories ??= new WeakMap()
    registry.directories.set(pass, directory)
  }
  const { passes } = registry
  passes.add(pass)
  const forget = (): void => {
    passes.delete(pass)
  }
  pass.then(forget, forget)
  return pass
}

/** A failed lookup cannot prove a pass belongs to a different repository. */
function startupRepository(directory: string): Promise<string | undefined> {
  return repositoryIdentity(directory)
    .then((identity) => realpath(identity))
    .catch(() => undefined)
}

/** Wait for startup passes in this repository, including linked worktrees. Each reports its own failure. */
async function autoResumePassesSettled(root: string, waiting?: () => Promise<void>): Promise<void> {
  const { passes, directories } = supervisedRunRegistry()
  if (passes.size === 0) {
    return
  }
  const repository = await startupRepository(root)
  const held: Promise<void>[] = []
  await forEachSequentially(passes, async (pass) => {
    const directory = directories?.get(pass)
    let owner: string | undefined
    if (repository !== undefined && directory !== undefined) {
      owner = await startupRepository(directory)
    }
    if ((owner === undefined || owner === repository) && passes.has(pass)) {
      held.push(pass)
    }
  })
  if (held.length > 0) {
    await waiting?.()
    await Promise.allSettled(held)
  }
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

export { autoResumePassesSettled, runEnding, trackAutoResumePass, trackRunEnding }
