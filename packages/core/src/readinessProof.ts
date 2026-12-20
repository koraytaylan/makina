/**
 * Reuse of a passed readiness proof. The preflight and execution witnesses run
 * in fresh checkouts of pinned commits, so their result is a function of those
 * commits, the plan as admitted, the settings and the host environment. A
 * repair's acceptance and the resume it then starts prove exactly the same
 * inputs minutes apart; the second admission reuses the first one's evidence
 * instead of rebuilding every fresh checkout.
 */
import { resolve } from "node:path"
import { witnessRoutes } from "./executionWitness.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { preflightChecks } from "./planChecks.ts"
import { proofEnvironment } from "./proofDigest.ts"
import { sha256Hex } from "./sha256.ts"
import { proofPrograms } from "./toolchainCommands.ts"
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

interface ReadinessKey {
  entry: string
  digest: string
  reusable: boolean
}

/** Capture the proof's inputs before the first witness and check them again before acceptance. */
async function readinessKey(inputs: ReadinessInputs): Promise<ReadinessKey> {
  const { root, plan, config, ref, approvalRef } = inputs
  const commands = [
    ...preflightChecks(plan),
    ...witnessRoutes(plan).flatMap(({ check, gates }) => [
      ...(check.actions ?? []),
      ...gates,
      check,
    ]),
  ]
  const environment = await proofEnvironment(root, commands, plan.toolchains)
  return {
    reusable: proofPrograms(commands).complete,
    entry: JSON.stringify([resolve(root), plan.slug]),
    digest: sha256Hex(JSON.stringify({ plan, config, ref, approvalRef, environment })),
  }
}

/**
 * The evidence of the plan's latest passed readiness proof, when it was proved
 * on exactly these inputs; undefined when any of them differs or nothing passed.
 */
function provenReadiness({ entry, digest, reusable }: ReadinessKey): string[] | undefined {
  const proof = readinessProofs().get(entry)
  if (!reusable || proof?.digest !== digest) {
    return undefined
  }
  return [...proof.evidence]
}

/** Remember a passed readiness proof as the plan's latest; only a pass is ever recorded. */
function recordReadiness(
  { entry, digest, reusable }: ReadinessKey,
  evidence: readonly string[],
): void {
  const proofs = readinessProofs()
  proofs.delete(entry)
  if (!reusable) {
    return
  }
  proofs.set(entry, { digest, evidence: [...evidence] })
  const [oldest] = proofs.keys()
  if (proofs.size > MAX_READINESS_PROOFS && oldest !== undefined) {
    proofs.delete(oldest)
  }
}

export type { ReadinessInputs }
export {
  MAX_READINESS_PROOFS,
  provenReadiness,
  READINESS_PROOFS_REGISTRY,
  readinessKey,
  recordReadiness,
}
