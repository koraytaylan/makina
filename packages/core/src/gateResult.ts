import type { FileObserver } from "./snapshotMeasurements.ts"
import type { Gate } from "./types.ts"
import { isUtf8Continuation } from "./utf8.ts"

const MAX_GATE_OUTPUT_LINES = 40

/** Byte bound on retained gate evidence, so one enormous line cannot flood prompts or checkpoints. */
const MAX_GATE_OUTPUT_BYTES = 65_536

/**
 * Gate evidence: `output` shows bounded diagnostics, while a failure's `fingerprint`
 * hashes the runner's capture with timing diagnostics and its host scratch path normalized.
 */
interface GateResult {
  passed: boolean
  output: string
  fingerprint?: string
  /** Automatic repair also masks counts, line numbers and object ids. */
  repairFingerprint?: string
  timedOut?: boolean
  /** The host or a signal ended the process, or it never started. */
  terminated?: boolean
  /**
   * How long the gate's own command ran: on a reused proof, the run that produced it, or absent once the
   * proof was read back from the state home.
   */
  durationMs?: number
  reused?: boolean
  /**
   * The host itself failed this proof (a changed checkout or shared Git state, or
   * unkeyable or changed inputs); such a failure is never the gate's own verdict.
   */
  violation?: boolean
  /** The gate's setup failed, so the gate command itself never ran. */
  preparation?: boolean
  /**
   * The host could not apply the gate's approved fix (it failed, broke a host boundary or was
   * refused by the sweep); no role can correct that, since no role runs a fix.
   */
  fixRefused?: true
}

/**
 * One event of an ordered gate sweep for progress reporting. `kind` "start" announces a command
 * about to run: the gate being checked, and that gate's own command (`phase` "gate") or one of
 * its preparation commands (`phase` "setup"), with the step's name and exact text. `kind`
 * "output" carries the latest line that command printed (`output`), throttled, while it runs.
 * Output events are display only: an observer must never await work on them.
 */
interface GateProgress {
  index: number
  total: number
  gate: Gate
  phase: "gate" | "setup" | "fix"
  step: string
  command: string
  kind: "start" | "output" | "wait"
  output?: string
  /** A queued call's dependency, read without renewing its deadline. */
  waitUntil?: GateWaitDeadline
}

type GateWaitDeadline = () => number

/** Optional cancellation and observation for one ordered gate sweep. */
interface GateRunOptions {
  signal?: AbortSignal
  /** The logger and observers only report progress and never change verification inputs. */
  readOnlyObservers?: boolean
  /** Awaited before the command it names runs, so the report precedes the work it describes. */
  onProgress?: (progress: GateProgress) => void | Promise<void>
  /** Reports each gate's result and any later invalidation of that result for display. */
  onResult?: (gate: Gate, result: GateResult) => void
  /** Told when a gate command holds its slot and is about to run, as a start event; display only. */
  onRunning?: (progress: GateProgress) => void
  /**
   * Fail the first gate command that changes project files or checkout Git
   * state, naming it. Proof sweeps whose gates may write only ignored output
   * set this; witness runs whose architect actions legitimately create
   * project files (such as an initial lockfile) leave it unset.
   */
  rejectCheckoutChanges?: boolean
  /**
   * With true only a host violation stops the sweep. With "command" only
   * ordinary command failures allow later gates to run.
   */
  continueAfterFailure?: boolean | "command"
  /** Skip reading and storing cached host proofs; used by lifecycle/witness sweeps that must always execute. */
  bypassCache?: boolean
  /** Receives this pass's proof digests by gate position for a later failure confirmation. */
  inputDigests?: Map<number, string>
  /** Precomputed checkout snapshot for the first gate's cache/checkout guard, when just measured. */
  initialSnapshot?: string
  /** A fresh baseline for this pass. Only report files measured in that scan. */
  beforePass?: (onFile?: FileObserver) => Promise<string | undefined> | Promise<void>
  /** Receives the latest unchanged checkout snapshot when the sweep finishes, or undefined when stale. */
  onFinalSnapshot?: (snapshot: string | undefined) => void
}

/** The last {@link MAX_GATE_OUTPUT_LINES} lines of gate output. */
function lastLines(output: string): string {
  // Scan back for the newline before the retained lines instead of splitting all output.
  let start = output.length
  let lines = 0
  while (lines < MAX_GATE_OUTPUT_LINES && start > 0) {
    start = output.lastIndexOf("\n", start - 1)
    lines += 1
  }
  if (lines === MAX_GATE_OUTPUT_LINES && start >= 0) {
    return output.slice(start + 1)
  }
  return output
}

/**
 * The first and the last {@link MAX_GATE_OUTPUT_LINES} lines of gate output, joined by
 * the count of the lines between them, or the whole output when the two windows meet.
 * A runner prints what it ran before its summary, so the head keeps evidence, such as
 * the named tests of a filtered suite, that the tail alone would drop.
 */
function headAndTailLines(output: string): string {
  const tail = lastLines(output)
  const tailStart = output.length - tail.length
  let headEnd = 0
  for (let lines = 0; lines < MAX_GATE_OUTPUT_LINES; lines += 1) {
    const newline = output.indexOf("\n", headEnd)
    if (newline < 0 || newline + 1 >= tailStart) {
      return output
    }
    headEnd = newline + 1
  }
  let omitted = 0
  for (let index = output.indexOf("\n", headEnd); index >= 0 && index < tailStart; ) {
    omitted += 1
    index = output.indexOf("\n", index + 1)
  }
  return `${output.slice(0, headEnd)}[${omitted} lines omitted]\n${tail}`
}

/**
 * At most {@link MAX_GATE_OUTPUT_BYTES} trailing UTF-8 bytes of `detail`, cut on a
 * scalar boundary and prefixed with the number of omitted bytes.
 */
function byteBounded(detail: string): string {
  const total = Buffer.byteLength(detail)
  if (total <= MAX_GATE_OUTPUT_BYTES) {
    return detail
  }
  // Every UTF-16 code unit encodes to at least one UTF-8 byte, so the byte suffix fits in
  // MAX_GATE_OUTPUT_BYTES + 1 trailing units; the extra unit covers a surrogate pair split
  // at the slice start, whose three-byte replacement character the cut below always skips.
  const bytes = Buffer.from(detail.slice(-(MAX_GATE_OUTPUT_BYTES + 1)))
  let cut = Math.max(0, bytes.byteLength - MAX_GATE_OUTPUT_BYTES)
  // Advance past continuation bytes so the retained suffix starts on a scalar boundary.
  while (cut < bytes.byteLength && isUtf8Continuation(bytes[cut])) {
    cut += 1
  }
  const kept = bytes.subarray(cut)
  return `[${total - kept.byteLength} earlier bytes omitted]\n${kept.toString("utf8")}`
}

/** Only a failure of the gate's own command can be confirmed or corrected. */
function gateCommandFailed(result: GateResult): boolean {
  return !(
    result.passed ||
    result.violation ||
    result.preparation ||
    result.timedOut ||
    result.terminated ||
    result.fixRefused
  )
}

/** An unchanged failure after a corrective pass needs intervention, not another identical retry. */
function gateBlocker(results: GateResult[], previous?: string): string | undefined {
  const failure = results.find((result) => !result.passed)
  if (failure?.timedOut) {
    return `Gate execution deadline reached; investigate the command or explicitly configure a longer timeout_ms before resuming.\n${failure.output}`
  }
  if (failure?.fixRefused) {
    return `The host could not apply a gate's approved fix, which no worker can correct: the fix command itself must change in the settings or the plan.\n${failure.output}`
  }
  if (failure?.fingerprint && failure.fingerprint === previous) {
    return `Repeated identical gate failure after a corrective pass; stopping without bypassing the gate or spending another worker.\n${failure.output}`
  }
  return undefined
}

export type { GateProgress, GateResult, GateRunOptions, GateWaitDeadline }
export { byteBounded, gateBlocker, gateCommandFailed, headAndTailLines }
