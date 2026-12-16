/**
 * Reuse of a passed readiness proof. The preflight and execution witnesses run
 * in fresh checkouts of pinned commits, so their result is a function of those
 * commits, the plan as admitted, the settings and the host environment. A
 * repair's acceptance and the resume it then starts prove exactly the same
 * inputs minutes apart; the second admission reuses the first one's evidence
 * instead of rebuilding every fresh checkout.
 */
import { resolve } from "node:path"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { sortedProcessEnvironment } from "./proofDigest.ts"
import { sha256Hex } from "./sha256.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/** Plans whose latest passed readiness proof the process remembers; the oldest is dropped first. */
const MAX_READINESS_PROOFS = 64

/** The registry key the remembered readiness proofs live under. */
const READINESS_PROOFS_REGISTRY = "readinessProofs.pipefail"

/** Everything a readiness proof's result depends on. */
interface ReadinessInputs {
  root: string
  /** The plan as admitted: its records and the progress the witnesses are scoped to. */
  plan: Plan
  config: FactoryConfig
  /** The commit the pending-task witnesses check out. */
  ref: string
  /** The commit the preflight and the integration witness check out. */
  approvalRef: string
}

/** One plan's latest passed proof: the digest of its inputs and the evidence it returned. */
interface ReadinessProof {
  digest: string
  evidence: string[]
}

/** The remembered proofs, keyed by repository root and plan, in the order they were recorded. */
function readinessProofs(): Map<string, ReadinessProof> {
  return reloadSafeRegistry(READINESS_PROOFS_REGISTRY, () => new Map<string, ReadinessProof>())
}

/** The registry entry of one plan of one repository. */
function proofEntry({ root, plan }: ReadinessInputs): string {
  return JSON.stringify([resolve(root), plan.slug])
}

/** One digest of every input of a readiness proof, the host environment included. */
function readinessDigest(inputs: ReadinessInputs): string {
  const { plan, config, ref, approvalRef } = inputs
  return sha256Hex(
    JSON.stringify({ plan, config, ref, approvalRef, environment: sortedProcessEnvironment() }),
  )
}

/**
 * The evidence of the plan's latest passed readiness proof, when it was proved
 * on exactly these inputs; undefined when any of them differs or nothing passed.
 */
function provenReadiness(inputs: ReadinessInputs): string[] | undefined {
  const proof = readinessProofs().get(proofEntry(inputs))
  if (proof?.digest !== readinessDigest(inputs)) {
    return undefined
  }
  return [...proof.evidence]
}

/** Remember a passed readiness proof as the plan's latest; only a pass is ever recorded. */
function recordReadiness(inputs: ReadinessInputs, evidence: readonly string[]): void {
  const proofs = readinessProofs()
  const entry = proofEntry(inputs)
  proofs.delete(entry)
  proofs.set(entry, { digest: readinessDigest(inputs), evidence: [...evidence] })
  const [oldest] = proofs.keys()
  if (proofs.size > MAX_READINESS_PROOFS && oldest !== undefined) {
    proofs.delete(oldest)
  }
}

export type { ReadinessInputs }
export { MAX_READINESS_PROOFS, provenReadiness, READINESS_PROOFS_REGISTRY, recordReadiness }
