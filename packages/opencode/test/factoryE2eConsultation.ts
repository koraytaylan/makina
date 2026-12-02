import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { CONSULTATION_LEAD } from "@makina/core/promptsConsult.ts"
import type { harness } from "./factoryE2eHarness.ts"

const TASK = "add-math-functions"
const TASK_FILE = "0101-add-math-functions"
const CHECKPOINT = "0001-add-math-module"
const DIRECTION = "Compute the sum through the existing helper rather than a new accumulator."
const VIABLE = JSON.stringify({ verdict: "VIABLE", direction: DIRECTION })
const BLOCKED_REASON = "The packet's touches omit the file the proof reads."
const BLOCKED = JSON.stringify({ verdict: "BLOCKED", reason: BLOCKED_REASON })

type Harness = Awaited<ReturnType<typeof harness>>

/** The sessions of one title prefix the run created for task 0101. */
function sessionsTitled(h: Harness, prefix: string): number {
  return h.api.created.filter((entry) => String(entry.title).startsWith(prefix)).length
}

/** The consultation prompts the architect received. */
function consultations(h: Harness): string[] {
  return h.api.prompts.filter((prompt) => prompt.startsWith(CONSULTATION_LEAD))
}

/** The first task's saved checkpoint record. */
async function savedTask(h: Harness) {
  return (await loadCheckpoint(h.root, CHECKPOINT))?.tasks[TASK]
}

export type { Harness }
export {
  BLOCKED,
  BLOCKED_REASON,
  consultations,
  DIRECTION,
  savedTask,
  sessionsTitled,
  TASK,
  TASK_FILE,
  VIABLE,
}
