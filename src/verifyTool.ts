import { errorMessage } from "./errorMessage.ts"
import { runGates } from "./gates.ts"
import { noop } from "./noop.ts"
import { MAKINA_PERMISSIONS, toolResult } from "./permissions.ts"
import type { MakinaTool } from "./plugin.ts"
import {
  CHECK_SELECTION_ERROR,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  roleVerification,
  type VerificationPolicy,
} from "./verification.ts"

/** The boolean argument that runs every approved check in order, spelled `all=true` in prompts and the tool description. */
const VERIFY_ALL_ARGUMENT = "all" as const

/**
 * The `makina_verify` tool: a factory role lists its approved checks, runs one
 * by name, or runs its whole catalog in order with `all`, under the policy
 * bound to its session; raw shell stays with the host. A malformed argument, an
 * unbound session or an unapproved check is refused as `{ ok: false, error }`
 * before any gate runs.
 */
function verifyToolDefinition(): MakinaTool {
  return {
    name: "verify",
    description: `List approved checks, run one by name, or run every approved check in order with ${VERIFY_ALL_ARGUMENT}=true after related edits; the catalog holds every gate that will judge this role's work, and identical inputs reuse host evidence.`,
    input: {
      type: "object",
      properties: { name: { type: "string" }, [VERIFY_ALL_ARGUMENT]: { type: "boolean" } },
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.verify,
    execute: async (raw, execution) => {
      const request = verifyRequest(raw)
      if ("error" in request) {
        return toolResult({ ok: false, error: request.error })
      }
      let policy: VerificationPolicy
      try {
        policy = roleVerification(execution.sessionID, request.name)
      } catch (error) {
        return toolResult({ ok: false, error: errorMessage(error) })
      }
      if (request.name === undefined && !request.all) {
        return toolResult(policy.gates)
      }
      return toolResult(await sweep(policy, execution.signal))
    },
  }
}

/** The validated `makina_verify` arguments, or the refusal for malformed ones. */
function verifyRequest(raw: unknown): { name?: string; all: boolean } | { error: string } {
  const { name, [VERIFY_ALL_ARGUMENT]: all } = (raw ?? {}) as {
    name?: unknown
    [VERIFY_ALL_ARGUMENT]?: unknown
  }
  if (name !== undefined && typeof name !== "string") {
    return { error: NON_STRING_CHECK_NAME_ERROR }
  }
  if (all !== undefined && typeof all !== "boolean") {
    return { error: NON_BOOLEAN_ALL_ERROR }
  }
  if (all === true && name !== undefined) {
    return { error: CHECK_SELECTION_ERROR }
  }
  return { name, all: all === true }
}

/**
 * Run the resolved checks checked like host sweeps, so the host can reuse a
 * role's passing proof of the same checkout. A stop unwinds the role's tool call;
 * any other host failure is a refusal.
 */
async function sweep(policy: VerificationPolicy, signal: AbortSignal): Promise<unknown> {
  try {
    return await runGates(policy.gates, policy.directory, noop, {
      signal,
      rejectCheckoutChanges: true,
    })
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, error: errorMessage(error) }
  }
}

export { VERIFY_ALL_ARGUMENT, verifyToolDefinition }
