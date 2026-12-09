/** What the work card suites share: a sound card and a process id that no longer runs. */

import process from "node:process"
import type { WorkCard, WorkRow } from "../src/workCardShape.ts"

/** The time every fixture card starts at. */
const CARD_START = 1_700_000_000_000
/** Milliseconds a write is given to settle before a test reads what it left. */
const SETTLE_MS = 50
/** Milliseconds between the events a reducer test plays. */
const EVENT_GAP_MS = 1000
/** A step number a reducer test counts to. */
const FIRST = 1

/** A sound card of a reading whose writer is this very process, with `changes` applied. */
function sampleCard(changes: Partial<WorkCard> = {}): WorkCard {
  return {
    id: "reading:ABC-12",
    kind: "reading",
    item: "ABC-12",
    title: "Integer math",
    stage: "reading-parts",
    startedAt: CARD_START,
    updatedAt: CARD_START,
    rows: [{ id: "reader:item", name: "Item reader", state: "running", startedAt: CARD_START }],
    writer: { pid: process.pid, startedAt: CARD_START },
    ...changes,
  }
}

function sampleRow(id: string, changes: Partial<WorkRow> = {}): WorkRow {
  return { id, name: `Reader ${id}`, state: "queued", ...changes }
}

/** The id of a process that has ended: a child that ran to its end and was waited for. */
async function endedProcessId(): Promise<number> {
  const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" })
  await child.exited
  return child.pid
}

export { CARD_START, EVENT_GAP_MS, endedProcessId, FIRST, SETTLE_MS, sampleCard, sampleRow }
