import { refuseUnknownKeys, tableValue } from "./configTable.ts"
import { isNonNegativeSafeInteger } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

type CapSetting =
  | "developerRetries"
  | "developerSteps"
  | "gateCorrections"
  | "taskAmendments"
  | "gateConfirmSeconds"
  | "planGateSeconds"
  | "agentRetries"
  | "agentRetryBackoffMs"
  | "planCriticIterations"
  | "integrationReviewIterations"
  | "reviewRounds"

/**
 * Each `[caps]` TOML key paired with the integer config setting it overrides and, when the
 * setting may be less than one, its least value.
 */
const CAP_KEYS: ReadonlyArray<readonly [tomlKey: string, setting: CapSetting, minimum?: number]> = [
  ["developer_retries", "developerRetries"],
  ["developer_steps", "developerSteps"],
  ["gate_corrections", "gateCorrections"],
  ["task_amendments", "taskAmendments"],
  ["gate_confirm_seconds", "gateConfirmSeconds"],
  ["plan_gate_seconds", "planGateSeconds", 0],
  ["agent_retries", "agentRetries"],
  ["agent_retry_backoff_ms", "agentRetryBackoffMs"],
  ["plan_critic_iterations", "planCriticIterations"],
  ["integration_review_iterations", "integrationReviewIterations"],
  ["review_rounds", "reviewRounds"],
]

/**
 * Legacy `[caps]` keys that existing config files may still carry. They are
 * validated like every other cap so a malformed value still fails closed, but
 * task retries now share `developer_retries`, so their values are not retained.
 */
const LEGACY_CAP_KEYS: readonly string[] = ["gate_iterations", "reviewer_iterations"]

const ALL_CAP_KEYS = [...CAP_KEYS.map(([key]) => key), ...LEGACY_CAP_KEYS]

function applyCaps(value: unknown, config: FactoryConfig): void {
  const caps = tableValue(value, "caps")
  if (caps === undefined) {
    return
  }
  refuseUnknownKeys(caps, "caps", ALL_CAP_KEYS)
  for (const tomlKey of LEGACY_CAP_KEYS) {
    capValue(caps, tomlKey)
  }
  for (const [tomlKey, setting, minimum] of CAP_KEYS) {
    const cap = capValue(caps, tomlKey, minimum)
    if (cap !== undefined) {
      config[setting] = cap
    }
  }
}

/** Read one optional `[caps]` entry, failing closed unless it is a safe integer of at least `minimum`. */
function capValue(caps: Record<string, unknown>, tomlKey: string, minimum = 1): number | undefined {
  const cap = caps[tomlKey]
  if (cap === undefined) {
    return undefined
  }
  if (!(isNonNegativeSafeInteger(cap) && cap >= minimum)) {
    throw new Error(`factory.toml: caps.${tomlKey} must be an integer >= ${minimum}`)
  }
  return cap
}

export { applyCaps, CAP_KEYS }
