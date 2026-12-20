import { AsyncLocalStorage } from "node:async_hooks"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalEvent } from "./journal.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"

function newTiming(plan: string) {
  return {
    plan,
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

const LEGACY_FIELDS = ["scans", "scanMs", "commands", "commandMs", "waitMs", "reused"] as const
const VERIFICATION_FIELDS = [...LEGACY_FIELDS, "inputMs", "lookupMs"] as const

/** Completed verification work during one invocation, with overlapping times in milliseconds. */
type VerificationTotals = Pick<Timing, (typeof LEGACY_FIELDS)[number]> &
  Partial<Pick<Timing, "inputMs" | "lookupMs">>

function validVerificationTotals(value: unknown): value is VerificationTotals {
  if (!isPlainRecord(value)) {
    return false
  }
  let fields: readonly string[] = LEGACY_FIELDS
  if (Object.hasOwn(value, "inputMs")) {
    fields = VERIFICATION_FIELDS
  }
  return (
    hasExactKeys(value, fields) && fields.every((field) => isNonNegativeSafeInteger(value[field]))
  )
}

function scope() {
  return reloadSafeRegistry("run-timing", () => new AsyncLocalStorage<Timing>())
}

/** Each admitted invocation owns its totals, including concurrent task workers. */
async function withRunTiming<T>(plan: string, work: () => Promise<T>): Promise<T> {
  const timing = newTiming(plan)
  try {
    return await scope().run(timing, work)
  } finally {
    const { started, ...counts } = timing
    journalEvent("run.timing", { ...counts, wallMs: elapsed(started) })
  }
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started)
}

/** Accumulate completed operations in the current run only. Parallel and nested work overlaps. */
function recordRunWork(counts: Partial<Omit<Timing, "started" | "plan">>): void {
  const timing = scope().getStore()
  if (timing) {
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
      timing[key] += counts[key] ?? 0
    }
  }
}

/** Snapshot the current invocation's counters when that plan already saves its checkpoint. */
function runVerificationTotals(plan: string): VerificationTotals | undefined {
  const timing = scope().getStore()
  if (timing?.plan !== plan) {
    return undefined
  }
  return {
    scans: timing.scans,
    scanMs: Math.round(timing.scanMs),
    inputMs: Math.round(timing.inputMs),
    lookupMs: Math.round(timing.lookupMs),
    commands: timing.commands,
    commandMs: Math.max(0, timing.commandMs),
    waitMs: timing.waitMs,
    reused: timing.reused,
  }
}

function runTimingNote(): string {
  const t = scope().getStore()
  if (!t) {
    return ""
  }
  return `\nRun timing (ms, overlapping totals) — elapsed ${elapsed(t.started)}, role turns ${Math.round(t.roleMs)} (${t.turns}), gate commands ${t.commandMs} (${t.commands}), gate slot wait ${t.waitMs}, checkout scans ${Math.round(t.scanMs)} (${t.scans}), declared inputs ${Math.round(t.inputMs)}, proof lookup ${Math.round(t.lookupMs)} (${t.reused} checks reused).`
}

export type { VerificationTotals }
export {
  recordRunWork,
  runTimingNote,
  runVerificationTotals,
  validVerificationTotals,
  withRunTiming,
}
