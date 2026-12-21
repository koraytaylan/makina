/** Validated snapshots for one queue scan. The cache never decides whether work may start. */
import type { BigIntStats } from "node:fs"
import { statSignature } from "./fsPath.ts"
import { boundedCacheScan } from "./hostRegistry.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"

const MAX_DASHBOARD_RECORDS = 2048
const MAX_CACHED_RECORD_BYTES = 4096
const MAX_SETTLED_RECORDS = 16_384
const MAX_WITH_COMMENTS_BYTES = 1024
const MAX_HISTORY_BYTES = 16_777_216
const NS_PER_MS = 1_000_000

type DashboardRecord = IntakeRecord & { readonly savedAt: number }
type ScanPurpose = "display" | "records" | "step"

interface IntakeSnapshot {
  readonly signature: string
  readonly display: DashboardRecord
  readonly record: IntakeRecord
}

interface SettledSnapshot extends IntakeSnapshot {
  readonly bytes: number
  readonly complete: boolean
}

/** Only validated, depth-bounded JSON reaches the shared cache. */
function freezeRecord(value: object): void {
  for (const field of Object.values(value)) {
    if (typeof field === "object" && field !== null) {
      freezeRecord(field)
    }
  }
  Object.freeze(value)
}

function isSettled(record: IntakeRecord): boolean {
  return record.state === "done" || record.state === "completed"
}

/**
 * A step may only reuse a settled item's key to skip it. Read anything it could act on
 * afresh. A separate display budget keeps history from evicting active items.
 */
function intakeHistory(purpose: ScanPurpose) {
  const history = boundedCacheScan<SettledSnapshot>("intake.history", MAX_SETTLED_RECORDS, {
    maxBytes: MAX_HISTORY_BYTES,
    // Snapshots inherited on reload from the per-record cache fit its old limit.
    bytes: (entry) => entry.bytes ?? MAX_WITH_COMMENTS_BYTES,
  })
  const active = boundedCacheScan<IntakeSnapshot>("intake.active", MAX_DASHBOARD_RECORDS)
  return {
    get(path: string, info: BigIntStats) {
      if (!info.isFile()) {
        return
      }
      const signature = statSignature(info)
      const settled = history.get(path)
      if (settled?.signature === signature && (purpose !== "records" || settled.complete)) {
        history.keep(path, settled)
        return settled
      }
      const cached = active.get(path)
      if (purpose === "display" && cached?.signature === signature) {
        active.keep(path, cached)
        return cached
      }
    },
    remember(path: string, info: BigIntStats, record: IntakeRecord) {
      freezeRecord(record)
      const signature = statSignature(info)
      const savedAt = Number(info.mtimeNs) / NS_PER_MS
      const { posted, noted, ...fields } = record
      const display = Object.freeze({ ...fields, savedAt })
      const snapshot = { signature, record, display }
      if (isSettled(record)) {
        let retained = record
        if (info.size > MAX_WITH_COMMENTS_BYTES && (posted !== undefined || noted !== undefined)) {
          retained = Object.freeze(fields)
        }
        history.keep(path, {
          signature,
          display,
          record: retained,
          complete: retained === record,
          bytes: Buffer.byteLength(JSON.stringify(retained)),
        })
      } else if (info.size <= MAX_CACHED_RECORD_BYTES) {
        active.keep(path, snapshot)
      }
      return snapshot
    },
    publish() {
      history.publish()
      active.publish()
    },
  }
}

/** A step needs the settled keys only. Preserve file order within each class of active work. */
function intakeQueue(records: readonly IntakeRecord[]) {
  const taken = new Set<string>()
  const retryable = new Map<string, IntakeRecord>()
  const approved: IntakeRecord[] = []
  const ready: IntakeRecord[] = []
  const planning: IntakeRecord[] = []
  for (const record of records) {
    if (record.state === "blocked" || record.state === "deferred") {
      retryable.set(record.key, record)
    } else {
      taken.add(record.key)
    }
    if (record.state === "approved") {
      approved.push(record)
    } else if (record.state === "ready") {
      ready.push(record)
    } else if (record.state === "planning") {
      planning.push(record)
    }
  }
  return { taken, retryable, approved, pending: [...ready, ...planning] }
}

type IntakeQueue = ReturnType<typeof intakeQueue>

export type { DashboardRecord, IntakeQueue, ScanPurpose }
export { intakeHistory, intakeQueue, MAX_DASHBOARD_RECORDS }
