import { excerptEnd } from "./excerpt.ts"
import type { GateProgress, GateRunOptions } from "./gateResult.ts"
import type { Gate } from "./types.ts"

/** The shortest interval between two live output events of one command. */
const LIVE_OUTPUT_INTERVAL_MS = 1000
/** Progress meters also overwrite a line with a bare carriage return. */
const LINE_BREAK = /[\r\n]/u
/** The longest live output line a progress event carries. */
const LIVE_OUTPUT_LINE_CHARACTERS = 160

/**
 * An observer of one running command's output: it keeps the latest non-empty line and emits it
 * at most once per {@link LIVE_OUTPUT_INTERVAL_MS}, so a chatty command never floods a view. A
 * line skipped by the throttle is shown by the next line that is emitted.
 */
function liveOutputObserver(emit: (line: string) => void): (text: string) => void {
  let partial = ""
  let latest = ""
  let lastEmitted = Number.NEGATIVE_INFINITY
  return (text) => {
    // Bound the unfinished line on every read, even while rendering is throttled.
    const lines = (partial + text).split(LINE_BREAK)
    const unfinished = lines.pop() ?? ""
    const visible = unfinished.trim() || lines.findLast((line) => line.trim() !== "")?.trim()
    partial = excerptEnd(unfinished.trimStart(), LIVE_OUTPUT_LINE_CHARACTERS)
    if (visible) {
      latest = excerptEnd(visible, LIVE_OUTPUT_LINE_CHARACTERS)
    }
    const now = Date.now()
    if (latest !== "" && now - lastEmitted >= LIVE_OUTPUT_INTERVAL_MS) {
      lastEmitted = now
      emit(latest)
    }
  }
}

/**
 * The progress reporter of one gate in a sweep: `announce` reports a command before it runs and
 * `observe` returns the output observer of a command, both tagged with the gate's position.
 */
function sweepReporter(
  onProgress: GateRunOptions["onProgress"],
  gates: readonly Gate[],
  offset: number,
  onRunning?: GateRunOptions["onRunning"],
) {
  const index = offset + 1
  const gate = gates[offset] as Gate
  const event = (phase: GateProgress["phase"], step: string, command: string) => ({
    index,
    total: gates.length,
    gate,
    phase,
    step,
    command,
  })
  const waiting = (
    phase: GateProgress["phase"],
    step: string,
    command: string,
    output = "waiting for a free gate slot",
  ) => onProgress?.({ ...event(phase, step, command), kind: "wait", output })
  return {
    announce: (phase: GateProgress["phase"], step: string, command: string) =>
      onProgress?.({ ...event(phase, step, command), kind: "start" }),
    waiting,
    waitingForPreparation: () =>
      waiting("gate", gate.name, gate.command, "waiting for verification in this checkout"),
    waitingForProof: () =>
      waiting("gate", gate.name, gate.command, "waiting for verification of this gate"),
    // A command that holds its slot reports it runs, as a start event, without awaiting its observer.
    running: (phase: GateProgress["phase"], step: string, command: string) =>
      onRunning?.({ ...event(phase, step, command), kind: "start" }),
    // An output event is sent synchronously from the command's stream; its observer never awaits.
    observe: (phase: GateProgress["phase"], step: string, command: string) => {
      if (onProgress === undefined) {
        return
      }
      return liveOutputObserver((line) => {
        onProgress({ ...event(phase, step, command), kind: "output", output: line })
      })
    },
  }
}

/** The progress reporter of one gate position, as {@link sweepReporter} builds it. */
type SweepReporter = ReturnType<typeof sweepReporter>

/** The options of the command a gate runs: its signal, its output and its queueing report. */
function commandOptions(
  reporter: SweepReporter,
  phase: GateProgress["phase"],
  step: string,
  command: string,
) {
  return {
    onOutput: reporter.observe(phase, step, command),
    onWait: () => reporter.waiting(phase, step, command),
    onRun: () => reporter.running(phase, step, command),
  }
}

export type { SweepReporter }
export {
  commandOptions,
  LIVE_OUTPUT_INTERVAL_MS,
  LIVE_OUTPUT_LINE_CHARACTERS,
  liveOutputObserver,
  sweepReporter,
}
