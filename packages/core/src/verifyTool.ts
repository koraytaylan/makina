import { errorMessage } from "./errorMessage.ts"
import { codePointPrefix, excerpt } from "./excerpt.ts"
import { type GateResult, gateCommandFailed } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { noop } from "./noop.ts"
import { MAKINA_PERMISSIONS, toolResult, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import { sweepChecks } from "./planChecks.ts"
import type { MakinaTool } from "./pluginContract.ts"
import type { Gate } from "./types.ts"
import {
  CHECK_SELECTION_ERROR,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  roleVerification,
} from "./verification.ts"
import { observeVerification, type VerificationPolicy } from "./verificationRegistry.ts"

/** Shared diagnostic character budget for all failures in one tool reply. */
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
    description: `List approved checks, run one by name, or run every check that judges this role's work in order with ${VERIFY_ALL_ARGUMENT}=true after related edits; a check marked requestOnly runs only by name, identical inputs reuse host evidence, and the host can apply an approved fix only if the check's own command fails during acceptance.`,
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
      return toolResult(await sweep(policy, execution.signal, request.name))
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
  requested?: string,
): Promise<GateResult[] | { ok: false; error: string }> {
  try {
    using observer = observeVerification(policy, signal)
    const results = await runGates(policy.gates, policy.directory, noop, {
      signal,
      readOnlyObservers: true,
      onProgress: observer.onProgress,
      onRunning: observer.onRunning,
      onResult: observer.onResult,
      rejectCheckoutChanges: true,
      continueAfterFailure: "command",
    })
    return results.map((result, index) => {
      const gate = policy.gates[index]
      const noted = withFixNotice(result, gate)
      if (requested !== undefined && gate && requested !== gate.name) {
        return {
          ...noted,
          output: `Gate '${gate.name}' also covers '${requested}'.\n${noted.output}`,
        }
      }
      return noted
    })
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, error: errorMessage(error) }
  }
}

/**
 * Only a failure eligible for correction in an acceptance sweep should lead a role to defer a fix.
 */
function withFixNotice(result: GateResult, gate: Gate | undefined): GateResult {
  if (!gateCommandFailed(result) || gate?.fix === undefined) {
    return result
  }
  return {
    ...result,
    output: `${result.output}\nIf this command fails during acceptance, the host can run its approved fix (${gate.fix}). Leave the fix to the host.`,
  }
}

/** One line per gate of an `all` sweep, with only failures' output, so the whole result stays readable in one tool reply. */
async function wholeSweep(policy: VerificationPolicy, signal: AbortSignal): Promise<unknown> {
  const { gates, repeats } = sweepChecks(policy.gates)
  const results = await sweep({ ...policy, gates }, signal)
  if (!Array.isArray(results)) {
    return results
  }
  const failures = results.filter((result) => !result.passed).length
  const limit = Math.floor(MAX_SWEEP_FAILURE_CHARACTERS / Math.max(1, failures))
  const aliases = new Map(repeats.map(({ name, standsIn }) => [name, standsIn]))
  const byName = new Map(gates.map(({ name }, index) => [name, results[index]]))
  return policy.gates.map(({ name }) => {
    const sameAs = aliases.get(name)
    const result = byName.get(sameAs ?? name)
    if (!result) {
      return {
        name,
        skipped: `Verification stopped at '${gates[results.length - 1]?.name}'.`,
      }
    }
    const { passed, output, reused } = result
    if (sameAs !== undefined) {
      return { name, sameAs, passed }
    }
    if (passed) {
      return { name, passed, reused }
    }
    return { name, passed, output: codePointPrefix(excerpt(output, limit), limit) }
  })
}

export { MAX_SWEEP_FAILURE_CHARACTERS, verifyToolDefinition }
