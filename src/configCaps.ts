import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

type CapSetting =
  | "developerRetries"
  | "developerSteps"
  | "gateCorrections"
  | "agentRetries"
  | "agentRetryBackoffMs"
  | "planCriticIterations"
  | "integrationReviewIterations"

/** Each `[caps]` TOML key paired with the positive-integer config setting it overrides. */
const CAP_KEYS: ReadonlyArray<readonly [tomlKey: string, setting: CapSetting]> = [
  ["developer_retries", "developerRetries"],
  ["developer_steps", "developerSteps"],
  ["gate_corrections", "gateCorrections"],
  ["agent_retries", "agentRetries"],
  ["agent_retry_backoff_ms", "agentRetryBackoffMs"],
  ["plan_critic_iterations", "planCriticIterations"],
  ["integration_review_iterations", "integrationReviewIterations"],
]

/**
 * Legacy `[caps]` keys that existing config files may still carry. They are
 * validated like every other cap so a malformed value still fails closed, but
 * task retries now share `developer_retries`, so their values are not retained.
 */
const LEGACY_CAP_KEYS: readonly string[] = ["gate_iterations", "reviewer_iterations"]

function applyCaps(caps: unknown, config: FactoryConfig): void {
  if (caps === undefined) {
    return
  }
  if (!isPlainRecord(caps)) {
    throw new Error("factory.toml: caps must be a table")
  }
  for (const tomlKey of LEGACY_CAP_KEYS) {
    capValue(caps, tomlKey)
  }
  for (const [tomlKey, setting] of CAP_KEYS) {
    const cap = capValue(caps, tomlKey)
    if (cap !== undefined) {
      config[setting] = cap
    }
  }
}

/** Read one optional `[caps]` entry, failing closed unless it is a positive safe integer. */
function capValue(caps: Record<string, unknown>, tomlKey: string): number | undefined {
  const cap = caps[tomlKey]
  if (cap === undefined) {
    return undefined
  }
  if (!isPositiveSafeInteger(cap)) {
    throw new Error(`factory.toml: caps.${tomlKey} must be an integer >= 1`)
  }
  return cap
}

export { applyCaps, CAP_KEYS }
