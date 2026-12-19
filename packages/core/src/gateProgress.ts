import { excerptEnd } from "./excerpt.ts"
import type { GateProgress, GateRunOptions, GateWaitDeadline } from "./gateResult.ts"
import { DEFAULT_GATE_TIMEOUT_MS } from "./runShell.ts"
import type { Gate } from "./types.ts"

/** The shortest interval between two live output events of one command. */
const LIVE_OUTPUT_INTERVAL_MS = 1000
/** Progress meters also overwrite a line with a bare carriage return. */
const LINE_BREAK = /[\r\n]/u
/** The longest live output line a progress event carries. */
const LIVE_OUTPUT_LINE_CHARACTERS = 160

function commandTimeout({ phase, gate, step }: GateProgress): number {
  let timeout = gate.timeoutMs
  if (phase === "setup") {
    timeout = gate.setup?.find((setup) => setup.name === step)?.timeoutMs
  }
  return timeout ?? DEFAULT_GATE_TIMEOUT_MS
}

/** The finite initial grace for a queued call, plus the actual deadline of its dependency. */
function waitDeadline(progress: GateProgress): GateWaitDeadline {
  const until = Date.now() + Math.max(DEFAULT_GATE_TIMEOUT_MS, commandTimeout(progress))
  return () => Math.max(until, progress.waitUntil?.() ?? 0)
}

/** A proof owner publishes deadlines of its current step even when it has no role observer. */
function sweepDeadline(signal?: AbortSignal) {
  let deadline: GateWaitDeadline = () => 0
  return {
    read: () => {
      if (signal?.aborted) {
        return 0
      }
      return deadline()
    },
    announce(progress: GateProgress) {
      deadline = waitDeadline(progress)
    },
    running(progress: GateProgress) {
      const until = Date.now() + commandTimeout(progress)
      deadline = () => until
    },
  }
}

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
  gates: readonly Gate[],
  offset: number,
  { onProgress, onRunning }: Pick<GateRunOptions, "onProgress" | "onRunning">,
  activity?: ReturnType<typeof sweepDeadline>,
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
    {
      output = "waiting for a free gate slot",
      waitUntil,
    }: { output?: string; waitUntil?: GateWaitDeadline } = {},
  ) => {
    const progress = { ...event(phase, step, command), kind: "wait" as const, output, waitUntil }
    activity?.announce(progress)
    return onProgress?.(progress)
  }
  return {
    announce: (phase: GateProgress["phase"], step: string, command: string) => {
      const progress = { ...event(phase, step, command), kind: "start" as const }
      activity?.announce(progress)
      return onProgress?.(progress)
    },
    waiting,
    waitingForPreparation: (until: GateWaitDeadline) =>
      waiting("gate", gate.name, gate.command, {
        output: "waiting for verification in this checkout",
        waitUntil: until,
      }),
    waitingForProof: (until: GateWaitDeadline) =>
      waiting("gate", gate.name, gate.command, {
        output: "waiting for verification of this gate",
        waitUntil: until,
      }),
    deadline: activity?.read,
    // A command that holds its slot reports it runs, as a start event, without awaiting its observer.
    running: (phase: GateProgress["phase"], step: string, command: string) => {
      const progress = { ...event(phase, step, command), kind: "start" as const }
      activity?.running(progress)
      onRunning?.(progress)
    },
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
    onWait: (until: GateWaitDeadline) =>
      reporter.waiting(phase, step, command, { waitUntil: until }),
    onRun: () => reporter.running(phase, step, command),
  }
}

export type { SweepReporter }
export {
  commandOptions,
  commandTimeout,
  LIVE_OUTPUT_INTERVAL_MS,
  LIVE_OUTPUT_LINE_CHARACTERS,
  liveOutputObserver,
  sweepDeadline,
  sweepReporter,
  waitDeadline,
}
