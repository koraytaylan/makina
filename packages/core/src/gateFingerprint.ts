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
 * plus any violation the gate layer appended, with its private scratch path normalized.
 * Fingerprints use that text before the presentation limits omit lines or bytes.
 * `basis` is never published or cached.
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
      ...failureFingerprints(nextBasis),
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
/** Explicit ISO-8601 log timestamps, including bracketed log prefixes. */
const ISO_TIMESTAMP_PATTERN =
  /^(?<prefix>at |\[)\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?=[ \t\]]|$)/gmu
/** Wall-clock log prefixes, excluding `file:line:column` locations and assertion values. */
const CLOCK_TIME_PATTERN =
  /^(?<prefix>at (?:<timestamp> )?|\[)\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?=[ \t\]]|$)/gmu
/** Recognizable timing diagnostics: Bun tests/summary, Cargo summary/build, or explicit elapsed lines. */
const DURATION_PATTERN =
  /^(?<prefix>\((?:pass|fail|skip)\) .+ \[|Ran \d+ tests? across \d+ files?\. \[|took |test result: .+ finished in |[ \t]*Finished .+ in |(?:at )?<timestamp> <time> \()\d+(?:\.\d+)? ?(?:ns|µs|μs|us|ms|min|s|m)(?<suffix>[\])]?)(?=\r?$)/gmu

/**
 * Normalize recognizable timing diagnostics and invisible terminal escapes, preserving
 * the rest of the gate's diagnostic text, including time values used in assertions.
 */
function normalizedDiagnostic(output: string): string {
  return output
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(ISO_TIMESTAMP_PATTERN, (_, prefix: string) => `${prefix}<timestamp>`)
    .replace(CLOCK_TIME_PATTERN, (_, prefix: string) => `${prefix}<time>`)
    .replace(
      DURATION_PATTERN,
      (_, prefix: string, suffix: string) => `${prefix}<duration>${suffix}`,
    )
}

function failureFingerprint(output: string): string {
  return sha256Hex(normalizedDiagnostic(output))
}

/**
 * A blocker's identity across reruns. Mask a whole hex run only if it contains a digit
 * (a count, duration, line number or object id), then collapse whitespace.
 */
function blockerFingerprint(blocker: string): string {
  return sha256Hex(
    blocker
      .replace(/(?<![0-9a-f])[a-f]*\d[0-9a-f]*/giu, "#")
      .replace(/\s+/gu, " ")
      .trim(),
  )
}

/** Preserve exact assertion values for gate corrections, but mask numbers for repair progress. */
function failureFingerprints(basis: string) {
  const normalized = normalizedDiagnostic(basis)
  return { fingerprint: sha256Hex(normalized), repairFingerprint: blockerFingerprint(normalized) }
}

/** Combine fixed-width digests without applying the numeric mask to the digests themselves. */
function combinedBlockerFingerprint(
  results: readonly Pick<GateResult, "output" | "repairFingerprint">[],
): string {
  return sha256Hex(
    results.map((result) => result.repairFingerprint ?? blockerFingerprint(result.output)).join(""),
  )
}

export type { GateExecution }
export {
  blockerFingerprint,
  combinedBlockerFingerprint,
  failedExecution,
  failureFingerprint,
  failureFingerprints,
  gateExecutionIdentity,
}
