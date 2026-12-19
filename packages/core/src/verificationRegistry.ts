/** Process-wide bound role catalogs, proof caches and in-flight verification. */
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import { commandTimeout, waitDeadline } from "./gateProgress.ts"
import type { GateProgress, GateResult, GateWaitDeadline } from "./gateResult.ts"
import { reportGateWait } from "./gateSlots.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"

interface VerificationPolicy {
  directory: string
  gates: Gate[]
  allowShell: boolean
  activity: {
    revision: number
    calls: Set<VerificationCall>
  }
}

/** Each simultaneous tool call owns its own wait or command deadline. Reading it never extends it. */
interface VerificationCall {
  signal: AbortSignal
  phase: "checking" | "queued" | "running"
  until: number
  waitUntil?: GateWaitDeadline
}

function observeVerification({ activity }: VerificationPolicy, signal: AbortSignal) {
  const call: VerificationCall = { signal, phase: "checking", until: 0 }
  activity.calls.add(call)
  const mark = (phase: VerificationCall["phase"], duration = 0) => {
    call.phase = phase
    call.until = Date.now() + duration
    call.waitUntil = undefined
    activity.revision += 1
  }
  return {
    onProgress(progress: GateProgress) {
      const { kind } = progress
      if (kind === "wait") {
        mark("queued")
        call.waitUntil = waitDeadline(progress)
      } else if (kind === "start") {
        mark("checking")
      } else if (call.until > Date.now()) {
        // Stream activity changes the token but never moves the command deadline.
        activity.revision += 1
      }
    },
    onRunning(progress: GateProgress) {
      mark("running", commandTimeout(progress))
    },
    onResult: () => mark("checking"),
    [Symbol.dispose]() {
      activity.calls.delete(call)
      activity.revision += 1
    },
  }
}

/** Current verification of this bound session only. A cancelled call no longer protects the turn. */
function verificationActivity(sessionId: string) {
  const activity = verificationRegistry().sessions.get(sessionId)?.activity
  if (activity) {
    for (const call of activity.calls) {
      if (!call.signal.aborted && (call.waitUntil?.() ?? call.until) > Date.now()) {
        return { revision: activity.revision, phase: call.phase }
      }
    }
  }
  return { revision: activity?.revision ?? 0, phase: undefined }
}

interface VerificationRegistry {
  sessions: Map<string, VerificationPolicy>
  cache: Map<string, GateResult>
  pending: Map<string, Promise<GateResult>>
}

function verificationRegistry(): VerificationRegistry {
  return reloadSafeRegistry<VerificationRegistry>("verification", () => ({
    sessions: new Map(),
    cache: new Map(),
    pending: new Map(),
  }))
}

/** Pending promises retain their shape across plugin reloads; the deadline belongs to the owner. */
function proofDeadlines(): WeakMap<Promise<unknown>, GateWaitDeadline> {
  return reloadSafeRegistry("verificationProofDeadlines", () => new WeakMap())
}

interface PreparedProof {
  result: GateResult
  digest?: string
}

interface PreparationOutcome {
  violation?: GateResult
  failures: Map<string, PreparedProof>
}

/**
 * Reserve the checkout from the first prepared gate until sweep disposal. Later gates
 * can consume the same setup without running it again. A waiter must read its inputs
 * afresh and can adopt only an equivalent command failure with a matching digest.
 */
function coordinatedPreparation(
  directory: string,
  signal?: AbortSignal,
  deadline?: GateWaitDeadline,
) {
  const pending = reloadSafeRegistry(
    "verificationPreparations",
    () => new Map<string, Promise<PreparationOutcome>>(),
  )
  const finished = Promise.withResolvers<PreparationOutcome>()
  if (deadline) {
    proofDeadlines().set(finished.promise, deadline)
  }
  const outcome: PreparationOutcome = { failures: new Map() }

  async function run(
    gate: Gate,
    execute: (waited?: { proof?: PreparedProof }) => Promise<PreparedProof>,
    onWait: (until: GateWaitDeadline) => void | Promise<void>,
  ): Promise<GateResult> {
    let previous: PreparationOutcome | undefined
    const violation = await repeatSequentially<GateResult | undefined>(async () => {
      signal?.throwIfAborted()
      const running = pending.get(directory)
      if (!running) {
        pending.set(directory, finished.promise)
        return
      }
      if (running === finished.promise) {
        return
      }
      reportGateWait(onWait, proofDeadlines().get(running))
      previous = await waitForProof(running, signal)
      signal?.throwIfAborted()
      return previous.violation ?? REPEAT
    })
    if (violation) {
      return violation
    }
    const key = JSON.stringify([gateExecutionIdentity(gate), gate.requestOnly])
    const proof = await execute(previous && { proof: previous.failures.get(key) })
    if (proof.result.violation) {
      outcome.violation = proof.result
    } else if (!proof.result.passed && proof.digest !== undefined) {
      outcome.failures.set(key, proof)
    }
    return proof.result
  }
  return {
    prepared: new Set<string>(),
    run,
    [Symbol.dispose]() {
      if (pending.get(directory) === finished.promise) {
        pending.delete(directory)
        finished.resolve(outcome)
      }
    },
  }
}

/**
 * Wait for another caller's work to settle. If its owner was cancelled or failed to run,
 * the caller can execute under its own signal.
 * @throws When this caller's own `signal` aborts.
 */
async function settledProof<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  try {
    return await waitForProof(pending, signal)
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
  }
}

async function waitForProof<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return pending
  }
  signal.throwIfAborted()
  let cancel: () => void = () => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

export type { PreparedProof, VerificationPolicy }
export {
  coordinatedPreparation,
  observeVerification,
  proofDeadlines,
  settledProof,
  verificationActivity,
  verificationRegistry,
  waitForProof,
}
