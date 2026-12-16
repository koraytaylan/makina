/** Gate execution records, reusable identities and timing-independent failure fingerprints. */
import type { GateResult } from "./gateResult.ts"
import { sha256Hex } from "./sha256.ts"
import type { Gate } from "./types.ts"

type GateExecutionIdentity = Omit<Gate, "afterLanding" | "requestOnly" | "setup"> & {
  setup: GateExecutionIdentity[]
}

/** Scheduling is separate from the proof a named gate and its ordered setup can produce. */
function gateExecutionIdentity(gate: Gate): GateExecutionIdentity {
  return {
    name: gate.name,
    scope: gate.scope ?? "integration",
    command: gate.command,
    inputs: gate.inputs,
    setup: gate.setup?.map(gateExecutionIdentity) ?? [],
    fix: gate.fix,
    timeoutMs: gate.timeoutMs,
  }
}

/**
 * One gate execution: its published evidence plus `basis`, the host-internal text its
 * failure identity derives from: the gate header and the runner's bounded capture,
 * plus any violation the gate layer appended. Fingerprints use that text before
 * the presentation limits omit lines or bytes. `basis` is never published or cached.
 */
interface GateExecution {
  result: GateResult
  basis: string
}

/**
 * Fail `execution` with `violations` appended to its output, fingerprinting the
 * failure from the extended basis exactly like the gate's own.
 */
function failedExecution({ result, basis }: GateExecution, ...violations: string[]): GateExecution {
  const nextBasis = [basis, ...violations].join("\n")
  return {
    result: {
      ...result,
      passed: false,
      violation: true,
      output: [result.output, ...violations].join("\n"),
      fingerprint: failureFingerprint(nextBasis),
    },
    basis: nextBasis,
  }
}

/** The ESC control character that introduces ANSI terminal sequences. */
const ESCAPE_CODE_POINT = 0x1b
/** ANSI control sequences (colors, cursor movement) that terminals render invisibly. */
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCodePoint(ESCAPE_CODE_POINT)}\\[[0-9;?]*[ -/]*[@-~]`,
  "gu",
)
/** ISO-8601 date-times such as `2026-10-20T12:34:56.789Z` or `2026-10-20 12:34`. */
const ISO_TIMESTAMP_PATTERN =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/gu
/** Wall-clock times such as `12:34:56.789`, excluding `file:line:column` locations. */
const CLOCK_TIME_PATTERN = /(?<![\d:])\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?![\d:])/gu
/** Elapsed durations such as bun's `[12.34ms]`, `1.23s` or `(450 ms)`. */
const DURATION_PATTERN = /\b\d+(?:\.\d+)? ?(?:ns|µs|μs|us|ms|min|s|m)\b/gu

/**
 * Identify a failure independently of elapsed-time diagnostics: the hash covers the
 * output with ANSI escapes removed and only timestamps and durations replaced, so an
 * unchanged failure repeats its fingerprint while different assertions stay distinct.
 */
function failureFingerprint(output: string): string {
  const normalized = output
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(ISO_TIMESTAMP_PATTERN, "<timestamp>")
    .replace(CLOCK_TIME_PATTERN, "<time>")
    .replace(DURATION_PATTERN, "<duration>")
  return sha256Hex(normalized)
}

export type { GateExecution }
export { failedExecution, failureFingerprint, gateExecutionIdentity }
