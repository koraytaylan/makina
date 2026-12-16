import { excerptEnd } from "./excerpt.ts"
import { failedExecution } from "./gateFingerprint.ts"
import {
  checkedGate,
  preparationState,
  preparationViolation,
  verifiedSweepSnapshot,
  verifySweepInputs,
} from "./gateGuard.ts"
import {
  type GateProgress,
  type GateResult,
  type GateRunOptions,
  gateCommandFailed,
} from "./gateResult.ts"
import { type GateCommandOptions, runGate } from "./gateRun.ts"
import { findSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"
import { reusableProof, type VerifiedGateOptions, verifiedGate } from "./verifiedGate.ts"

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
  return {
    announce: (phase: GateProgress["phase"], step: string, command: string) =>
      onProgress?.({ ...event(phase, step, command), kind: "start" }),
    // A queued command reports its wait; the wait is awaited so it precedes the queueing.
    waiting: (phase: GateProgress["phase"], step: string, command: string) =>
      onProgress?.({
        ...event(phase, step, command),
        kind: "wait",
        output: "waiting for a free gate slot",
      }),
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

/**
 * Execute ordered gates until the first failure the caller cannot continue past.
 * A host violation always ends the sweep.
 */
async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress, onResult, onRunning, continueAfterFailure } = options
  const { rejectCheckoutChanges = false, bypassCache = false } = options
  const results: GateResult[] = []
  const inputDigests = options.inputDigests ?? new Map<number, string>()
  inputDigests.clear()
  const prepared = new Set<string>()
  let snapshot: string | undefined
  onSnapshot(options.initialSnapshot)
  function onSnapshot(next: string | undefined): void {
    if (rejectCheckoutChanges) {
      snapshot ??= next
    }
  }
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    const reporter = sweepReporter(onProgress, gates, offset, onRunning)
    await reporter.announce("gate", gate.name, gate.command)
    const result = await preparedGate(gate, worktree, log, {
      prepared,
      signal,
      rejectCheckoutChanges,
      bypassCache,
      reporter,
      snapshot,
      onSnapshot,
      onDigest: (digest) => {
        if (rejectCheckoutChanges && gate.inputs) {
          inputDigests.set(offset, digest)
        }
      },
    })
    if (result.reused) {
      log(`gate '${gate.name}': reused host proof for identical inputs`)
    }
    results.push(result)
    onResult?.(gate, result)
    if (
      result.passed ||
      (continueAfterFailure === true && !result.violation) ||
      (continueAfterFailure === "command" && gateCommandFailed(result))
    ) {
      return
    }
    return result
  })
  await verifySweepInputs(gates, results, worktree, { signal, inputDigests, onResult })
  // A cached gate never ran its own checkout guard. Verify the shared read once, after
  // the last observer, even if every gate reused a proof.
  if (snapshot !== undefined) {
    snapshot = await verifiedSweepSnapshot(worktree, snapshot, results, options)
  }
  options.onFinalSnapshot?.(snapshot)
  return results
}

async function runSetupCommands(
  setupCommands: readonly Gate[],
  worktree: string,
  log: (message: string) => void,
  options: { prepared: Set<string>; signal?: AbortSignal; reporter: SweepReporter },
): Promise<{
  readonly failure?: GateResult
  readonly evidence: readonly string[]
  readonly ran: boolean
}> {
  const { prepared, signal, reporter } = options
  const evidence: string[] = []
  let ran = false
  const failure = await findSequentially(
    setupCommands,
    async (setup): Promise<GateResult | undefined> => {
      const key = JSON.stringify(setup)
      if (prepared.has(key)) {
        return
      }
      signal?.throwIfAborted()
      ran = true
      await reporter.announce("setup", setup.name, setup.command)
      const before = await preparationState(worktree, signal)
      const execution = await runGate(setup, worktree, log, {
        signal,
        ...commandOptions(reporter, "setup", setup.name, setup.command),
      })
      const violation = preparationViolation(before, await preparationState(worktree, signal))
      if (violation) {
        const message = `Preparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
        return failedExecution(execution, message).result
      }
      if (!execution.result.passed) {
        return { ...execution.result, preparation: true }
      }
      prepared.add(key)
      evidence.push(execution.result.output)
    },
  )
  return { failure, evidence, ran }
}

/**
 * Prepare and verify one gate. An identical cached host proof executes nothing, so it
 * skips preparation entirely; otherwise setup runs first and the proof key is computed
 * afresh afterwards, because setup may change ignored files that are declared inputs.
 * When every setup command was already prepared earlier in the sweep, nothing ran since
 * the lookup, so its digest is reused rather than hashing the input closure again.
 */
async function preparedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: {
    prepared: Set<string>
    signal?: AbortSignal
    rejectCheckoutChanges: boolean
    bypassCache: boolean
    reporter: SweepReporter
    snapshot?: string
    onDigest: (digest: string) => void
    onSnapshot: (snapshot: string | undefined) => void
  },
): Promise<GateResult> {
  const { signal, rejectCheckoutChanges, bypassCache, reporter, snapshot, onSnapshot } = options
  const proof = { signal, checked: rejectCheckoutChanges, precomputedSnapshot: snapshot }
  let lookup: Awaited<ReturnType<typeof reusableProof>> = {}
  if (!bypassCache) {
    lookup = await reusableProof(gate, worktree, proof)
    onSnapshot(lookup.snapshot)
    if (lookup.proof && lookup.digest !== undefined) {
      options.onDigest(lookup.digest)
      return lookup.proof
    }
  }
  const setup = await runSetupCommands(gate.setup ?? [], worktree, log, options)
  if (setup.failure) {
    return { ...setup.failure, preparation: true }
  }
  const resultProof: VerifiedGateOptions = {
    signal,
    checked: rejectCheckoutChanges,
    bypassCache,
    onAfterSnapshot: onSnapshot,
    onDigest: options.onDigest,
  }
  if (!setup.ran && lookup.digest !== undefined) {
    resultProof.precomputedDigest = lookup.digest
    resultProof.precomputedSnapshot = lookup.snapshot ?? snapshot
  }
  // A preparation command ran after the sweep announced the gate, so the gate is announced again.
  if (setup.ran) {
    await reporter.announce("gate", gate.name, gate.command)
  }
  const result = await runOrVerifyGate(gate, worktree, log, {
    gateOptions: { signal, ...commandOptions(reporter, "gate", gate.name, gate.command) },
    resultProof,
  })
  if (setup.evidence.length > 0) {
    return { ...result, output: `${setup.evidence.join("\n")}\n${result.output}` }
  }
  return result
}

async function runOrVerifyGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: {
    gateOptions: GateCommandOptions
    resultProof: VerifiedGateOptions
  },
): Promise<GateResult> {
  const { gateOptions, resultProof } = options
  // Witness actions may write files. Fresh checked gates still have to prove their inputs.
  if (resultProof.bypassCache && !resultProof.checked) {
    return (await runGate(gate, worktree, log, gateOptions)).result
  }
  return verifiedGate(
    gate,
    worktree,
    (checkout) => {
      if (resultProof.checked) {
        return checkedGate(gate, worktree, log, { ...gateOptions, proof: checkout })
      }
      return runGate(gate, worktree, log, gateOptions)
    },
    resultProof,
  )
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
  runGates,
  sweepReporter,
}
