import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import type { GateResult } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { noop } from "./noop.ts"
import { MAKINA_PERMISSIONS, toolResult, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import type { MakinaTool } from "./pluginContract.ts"
import type { Gate } from "./types.ts"
import {
  CHECK_SELECTION_ERROR,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  roleVerification,
} from "./verification.ts"
import type { VerificationPolicy } from "./verificationRegistry.ts"

/** Bound on one failed gate's output in an `all` sweep's reply; the failure's own excerpt keeps its head and tail. */
const MAX_SWEEP_FAILURE_CHARACTERS = 6000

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
    description: `List approved checks, run one by name, or run every check that judges this role's work in order with ${VERIFY_ALL_ARGUMENT}=true after related edits; a check marked requestOnly runs only by name, identical inputs reuse host evidence, and a failed check that lists a fix is corrected by the host when it judges the work.`,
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
      if (request.all) {
        const gates = policy.gates.filter((gate) => !gate.requestOnly)
        return toolResult(await wholeSweep({ ...policy, gates }, execution.signal))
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
async function sweep(
  policy: VerificationPolicy,
  signal: AbortSignal,
): Promise<GateResult[] | { ok: false; error: string }> {
  try {
    const results = await runGates(policy.gates, policy.directory, noop, {
      signal,
      rejectCheckoutChanges: true,
    })
    return results.map((result, index) => withFixNotice(result, policy.gates[index]))
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, error: errorMessage(error) }
  }
}

/**
 * A failed check's result, saying when the host corrects it: a role never runs a
 * fix, so without this it would hand-correct, or report, a failure the host's own
 * sweep removes.
 */
function withFixNotice(result: GateResult, gate: Gate | undefined): GateResult {
  if (result.passed || gate?.fix === undefined) {
    return result
  }
  return {
    ...result,
    output: `${result.output}\nThe host corrects this failure itself: it runs this check's approved fix (${gate.fix}) when it judges the work. Do not correct it by hand and do not report it as a failure.`,
  }
}

/** One line per gate of an `all` sweep, with only failures' output, so the whole result stays readable in one tool reply. */
async function wholeSweep(policy: VerificationPolicy, signal: AbortSignal): Promise<unknown> {
  const results = await sweep(policy, signal)
  if (!Array.isArray(results)) {
    return results
  }
  return results.map(({ passed, output, reused }, index) => {
    const name = policy.gates[index]?.name
    if (passed) {
      return { name, passed, reused }
    }
    return { name, passed, output: excerpt(output, MAX_SWEEP_FAILURE_CHARACTERS) }
  })
}

export { MAX_SWEEP_FAILURE_CHARACTERS, verifyToolDefinition }
