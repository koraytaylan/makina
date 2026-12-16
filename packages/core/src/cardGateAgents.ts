/**
 * The gates of one sweep as agent rows on the card they judge: each gate is a row keyed by its
 * name, queued while it waits for a slot or another verification, running, then done or failed, so the next sweep of the
 * same gate replaces its row in place. The rows only observe the sweep: a gate's output, result and
 * order are exactly what they are without them.
 */
import type { GateProgress, GateResult } from "./gateResult.ts"
import type { CardAgentSink } from "./taskStages.ts"
import type { Gate } from "./types.ts"

/** Feeds one sweep's progress and results into its card's rows. */
interface CardGateRows {
  /** One progress event of the sweep: a command of a gate announced, or queued with its wait reason; output lines change nothing. */
  progress: (progress: GateProgress) => void
  /** A command of a gate that holds its slot and runs. */
  running: (progress: GateProgress) => void
  /** One gate's own result, which ends its row. */
  result: (gate: Gate, result: GateResult) => void
  /** Ends the rows a sweep left queued or running: stopped when `signal` aborted, else failed. */
  settle: (signal?: AbortSignal) => void
}

/** What a gate's row shows of the command it is at: the gate's own command, or the step of its setup or fix. */
function stepNote({ phase, step, command }: GateProgress): string {
  if (phase === "gate") {
    return command
  }
  return `${step}: ${command}`
}

/** The rows of a sweep on the card `sink` reports to, or none when nothing listens. */
function cardGateRows(sink: CardAgentSink | undefined): CardGateRows | undefined {
  if (sink === undefined) {
    return undefined
  }
  const open = new Map<string, string>()
  const report = (
    name: string,
    state: "queued" | "running" | "done" | "failed" | "stopped",
    note = open.get(name),
  ) => {
    sink({ id: name, kind: "gate", role: name, note, state, at: Date.now() })
  }
  return {
    progress: (progress) => {
      if (progress.kind === "output") {
        return
      }
      const { name } = progress.gate
      open.set(name, stepNote(progress))
      if (progress.kind === "wait") {
        report(name, "queued", progress.output)
      }
    },
    running: (progress) => {
      const { name } = progress.gate
      open.set(name, stepNote(progress))
      report(name, "running")
    },
    result: (gate, result) => {
      report(gate.name, (result.passed && "done") || "failed")
      open.delete(gate.name)
    },
    settle: (signal) => {
      const state = (signal?.aborted === true && "stopped") || "failed"
      for (const name of [...open.keys()]) {
        report(name, state)
        open.delete(name)
      }
    },
  }
}

export type { CardGateRows }
export { cardGateRows }
