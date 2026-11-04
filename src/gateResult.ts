import type { Gate } from "./types.ts"
import { isUtf8Continuation } from "./utf8.ts"

const MAX_GATE_OUTPUT_LINES = 40

/** Byte bound on retained gate evidence, so one enormous line cannot flood prompts or checkpoints. */
const MAX_GATE_OUTPUT_BYTES = 65_536

/**
 * Gate evidence: `output` keeps the raw diagnostics, while a failure's `fingerprint`
 * hashes them with timestamps and durations normalized, so identity ignores timing.
 */
interface GateResult {
  passed: boolean
  output: string
  fingerprint?: string
  timedOut?: boolean
  reused?: boolean
  /** A failure the caller proved pre-existing, so it is reported but not charged to the checkout. */
  preExisting?: boolean
  /**
   * The host itself failed this proof (a changed checkout or shared Git state, or
   * unkeyable or changed inputs); such a failure is never excused as pre-existing.
   */
  violation?: boolean
  /** The gate's setup failed, so the gate command itself never ran. */
  preparation?: boolean
}

/** One ordered gate about to run, exposed for bounded progress reporting. */
interface GateProgress {
  index: number
  total: number
  gate: Gate
}

/** Optional cancellation and observation for one ordered gate sweep. */
interface GateRunOptions {
  signal?: AbortSignal
  onProgress?: (progress: GateProgress) => void
  /**
   * Fail the first gate command that changes project files or checkout Git
   * state, naming it. Proof sweeps whose gates may write only ignored output
   * set this; witness runs whose architect actions legitimately create
   * project files (such as an initial lockfile) leave it unset.
   */
  rejectCheckoutChanges?: boolean
  /**
   * Judge a failed gate once more: a returned result replaces the failure (a
   * pre-existing failure the checkout did not cause), and the sweep continues
   * when it passes; undefined keeps the failure. A timeout, a failed setup or a
   * host-detected violation is never offered for excuse.
   */
  excuse?: (gate: Gate, failure: GateResult) => Promise<GateResult | undefined>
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

/** An unchanged failure after a corrective pass needs intervention, not another identical retry. */
function gateBlocker(results: GateResult[], previous?: string): string | undefined {
  const failure = results.find((result) => !result.passed)
  if (failure?.timedOut) {
    return `Gate execution deadline reached; investigate the command or explicitly configure a longer timeout_ms before resuming.\n${failure.output}`
  }
  if (failure?.fingerprint && failure.fingerprint === previous) {
    return `Repeated identical gate failure after a corrective pass; stopping without bypassing the gate or spending another worker.\n${failure.output}`
  }
  return undefined
}

export type { GateProgress, GateResult, GateRunOptions }
export { byteBounded, gateBlocker, lastLines }
