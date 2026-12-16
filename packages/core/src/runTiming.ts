import { AsyncLocalStorage } from "node:async_hooks"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalEvent } from "./journal.ts"

function newTiming() {
  return {
    started: performance.now(),
    turns: 0,
    roleMs: 0,
    scans: 0,
    bytes: 0,
    scanMs: 0,
    inputMs: 0,
    lookupMs: 0,
    commands: 0,
    commandMs: 0,
    waitMs: 0,
    reused: 0,
  }
}

type Timing = ReturnType<typeof newTiming>

function scope() {
  return reloadSafeRegistry("run-timing", () => new AsyncLocalStorage<Timing>())
}

/** Each admitted invocation owns its totals, including concurrent task workers. */
async function withRunTiming<T>(plan: string, work: () => Promise<T>): Promise<T> {
  const timing = newTiming()
  try {
    return await scope().run(timing, work)
  } finally {
    const { started, ...counts } = timing
    journalEvent("run.timing", { plan, ...counts, wallMs: elapsed(started) })
  }
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started)
}

/** Accumulate completed operations in the current run only. Parallel and nested work overlaps. */
function recordRunWork(counts: Partial<Omit<Timing, "started">>): void {
  const timing = scope().getStore()
  if (timing) {
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
      timing[key] += counts[key] ?? 0
    }
  }
}

function runTimingNote(): string {
  const t = scope().getStore()
  if (!t) {
    return ""
  }
  return `\nRun timing (ms, overlapping totals) — elapsed ${elapsed(t.started)}, role turns ${Math.round(t.roleMs)} (${t.turns}), gate commands ${t.commandMs} (${t.commands}), gate slot wait ${t.waitMs}, checkout scans ${Math.round(t.scanMs)} (${t.scans}), declared inputs ${Math.round(t.inputMs)}, proof lookup ${Math.round(t.lookupMs)} (${t.reused} checks reused).`
}

export { recordRunWork, runTimingNote, withRunTiming }
