/** The process-wide verification registry: bound role catalogs, cached proofs and pending proofs. */
import type { GateResult } from "./gateResult.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { Gate } from "./types.ts"

interface VerificationPolicy {
  directory: string
  gates: Gate[]
  allowShell: boolean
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

export type { VerificationPolicy }
export { verificationRegistry }
