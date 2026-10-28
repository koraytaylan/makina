import { errorMessage } from "./errorMessage.ts"
import { runGates } from "./gates.ts"
import { noop } from "./noop.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import type { MakinaTool } from "./plugin.ts"
import { roleVerification, type VerificationPolicy } from "./verification.ts"

function verifyRefusal(error: string): { content: string } {
  return { content: JSON.stringify({ ok: false, error }) }
}

/**
 * The `makina_verify` tool: a factory role lists its approved checks, or runs
 * one by name, under the policy bound to its session; raw shell stays with the
 * host. A malformed name, an unbound session or an unapproved check is refused
 * as `{ ok: false, error }` before any gate runs.
 */
export function verifyToolDefinition(): MakinaTool {
  return {
    name: "verify",
    description:
      "List approved checks or run one by name after related edits; workers can request only lightweight task checks, while architects may request any configured gate; identical declared inputs reuse host evidence.",
    input: {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.verify,
    execute: async (raw, execution) => {
      const { name } = (raw ?? {}) as { name?: unknown }
      if (name !== undefined && typeof name !== "string") {
        return verifyRefusal("name must be a string")
      }
      let policy: VerificationPolicy
      try {
        policy = roleVerification(execution.sessionID, name)
      } catch (error) {
        return verifyRefusal(errorMessage(error))
      }
      if (name === undefined) {
        return { content: JSON.stringify(policy.gates) }
      }
      const results = await runGates(policy.gates, policy.directory, noop, {
        signal: execution.signal,
      })
      return { content: JSON.stringify(results) }
    },
  }
}
