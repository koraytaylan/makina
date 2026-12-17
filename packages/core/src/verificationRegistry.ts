/** Process-wide bound role catalogs, proof caches and in-flight verification. */
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import type { GateProgress, GateResult } from "./gateResult.ts"
import { reportGateWait } from "./gateSlots.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { gateEnvironment } from "./proofDigest.ts"
import { DEFAULT_GATE_TIMEOUT_MS } from "./runShell.ts"
import { sha256Hex } from "./sha256.ts"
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
}

function observeVerification({ activity }: VerificationPolicy, signal: AbortSignal) {
  const call: VerificationCall = { signal, phase: "checking", until: 0 }
  activity.calls.add(call)
  const mark = (phase: VerificationCall["phase"], duration = 0) => {
    call.phase = phase
    call.until = Date.now() + duration
    activity.revision += 1
  }
  return {
    onProgress({ kind, gate }: GateProgress) {
      if (kind === "wait") {
        // A short command can queue behind a long one. Never spend its execution budget in line.
        mark("queued", Math.max(DEFAULT_GATE_TIMEOUT_MS, gate.timeoutMs ?? 0))
      } else if (kind === "start") {
        mark("checking")
      } else if (call.until > Date.now()) {
        // Stream activity changes the token but never moves the command deadline.
        activity.revision += 1
      }
    },
    onRunning({ phase, gate, step }: GateProgress) {
      let timeout = gate.timeoutMs
      if (phase === "setup") {
        timeout = gate.setup?.find((setup) => setup.name === step)?.timeoutMs
      }
      mark("running", timeout ?? DEFAULT_GATE_TIMEOUT_MS)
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
      if (!call.signal.aborted && call.until > Date.now()) {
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

interface PreparedProof {
  result: GateResult
  digest?: string
}

/** Separate from the existing registry so a plugin reload can join preparations begun by another instance. */
function pendingPreparations(): Map<string, Promise<PreparedProof>> {
  return reloadSafeRegistry("verificationPreparations", () => new Map())
}

/** Reserve setup and execution together. A caller that waited must key any proof afresh. */
async function coordinatedPreparation(
  gate: Gate,
  directory: string,
  run: (waited?: { proof?: PreparedProof }) => Promise<PreparedProof>,
  { signal, onWait }: { signal?: AbortSignal; onWait: () => void | Promise<void> },
): Promise<GateResult> {
  const key = sha256Hex(
    JSON.stringify([
      directory,
      gateExecutionIdentity(gate),
      gate.requestOnly,
      await gateEnvironment(directory),
    ]),
  )
  const pending = pendingPreparations()
  async function attempt(waited?: { proof?: PreparedProof }): Promise<GateResult> {
    signal?.throwIfAborted()
    const running = pending.get(key)
    if (running) {
      reportGateWait(onWait)
      const proof = await settledProof(running, signal)
      signal?.throwIfAborted()
      if (proof?.result.violation) {
        // A waiting sweep cannot accept a checkout a concurrent verification may have changed.
        return proof.result
      }
      return attempt({ proof })
    }
    const execution = run(waited)
    pending.set(key, execution)
    try {
      return (await execution).result
    } finally {
      pending.delete(key)
    }
  }
  return attempt()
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
  settledProof,
  verificationActivity,
  verificationRegistry,
  waitForProof,
}
