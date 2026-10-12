import { parse } from "smol-toml"
import type { FactoryConfig } from "./types.ts"

export class ConfigError extends Error {}

const CAP_KEYS = [
  "gate_iterations",
  "reviewer_iterations",
  "agent_retries",
  "agent_retry_backoff_ms",
  "plan_critic_iterations",
  "integration_review_iterations",
] as const

/** Roles that may carry a configured subagent model in `[models]`. */
const MODEL_KEYS = ["developer", "reviewer", "architect"] as const

/**
 * Parse `.makina/factory.toml` text into a validated config. Unknown keys —
 * obsolete keys left over from an older schema — are ignored so existing
 * config files survive schema changes; known keys fail closed.
 */
export function parseFactoryConfig(text: string): FactoryConfig {
  let raw: Record<string, unknown>
  try {
    raw = parse(text) as Record<string, unknown>
  } catch (error) {
    throw new ConfigError(`factory.toml is not valid TOML: ${(error as Error).message}`)
  }

  const config: FactoryConfig = {
    baseBranch: "develop",
    landStrategy: "squash",
    concurrency: 1,
    taskGrain: "intern",
    gateIterations: 5,
    reviewerIterations: 3,
    agentRetries: 3,
    agentRetryBackoffMs: 500,
    planCriticIterations: 3,
    integrationReviewIterations: 3,
    gates: [{ name: "true", command: "true" }],
    models: {},
  }

  const baseBranch = raw.base_branch
  if (baseBranch !== undefined && typeof baseBranch !== "string") {
    throw new ConfigError("factory.toml: base_branch must be a string")
  }
  if (typeof baseBranch === "string") {
    if (baseBranch.trim() === "") throw new ConfigError("factory.toml: base_branch must not be empty")
    config.baseBranch = baseBranch
  }

  const landStrategy = raw.land_strategy
  if (landStrategy !== undefined && landStrategy !== "squash" && landStrategy !== "merge") {
    throw new ConfigError("factory.toml: land_strategy must be 'squash' or 'merge'")
  }
  if (landStrategy === "squash" || landStrategy === "merge") config.landStrategy = landStrategy

  const concurrency = raw.concurrency
  if (concurrency !== undefined) {
    if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1) {
      throw new ConfigError("factory.toml: concurrency must be an integer >= 1")
    }
    config.concurrency = concurrency
  }

  const taskGrain = raw.task_grain
  if (taskGrain !== undefined && taskGrain !== "intern" && taskGrain !== "standard" && taskGrain !== "coarse") {
    throw new ConfigError("factory.toml: task_grain must be 'intern', 'standard', or 'coarse'")
  }
  if (taskGrain === "intern" || taskGrain === "standard" || taskGrain === "coarse") {
    config.taskGrain = taskGrain
  }

  const caps = raw.caps
  if (caps !== undefined) {
    if (typeof caps !== "object" || caps === null || Array.isArray(caps)) {
      throw new ConfigError("factory.toml: caps must be a table")
    }
    const apply = (tomlKey: (typeof CAP_KEYS)[number], target: keyof FactoryConfig) => {
      const value = (caps as Record<string, unknown>)[tomlKey]
      if (value === undefined) return
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new ConfigError(`factory.toml: caps.${tomlKey} must be an integer >= 1`)
      }
      ;(config as unknown as Record<string, number>)[target] = value
    }
    apply("gate_iterations", "gateIterations")
    apply("reviewer_iterations", "reviewerIterations")
    apply("agent_retries", "agentRetries")
    apply("agent_retry_backoff_ms", "agentRetryBackoffMs")
    apply("plan_critic_iterations", "planCriticIterations")
    apply("integration_review_iterations", "integrationReviewIterations")
  }

  const gates = raw.gates
  if (gates !== undefined) {
    if (!Array.isArray(gates) || gates.length === 0) {
      throw new ConfigError("factory.toml: [[gates]] must be a non-empty array")
    }
    config.gates = gates.map((gate, index) => {
      if (typeof gate !== "object" || gate === null) {
        throw new ConfigError(`factory.toml: gates[${index}] must be a table`)
      }
      const name = (gate as Record<string, unknown>).name
      const command = (gate as Record<string, unknown>).command
      if (typeof name !== "string" || name.trim() === "") {
        throw new ConfigError(`factory.toml: gates[${index}] needs a non-empty name`)
      }
      if (typeof command !== "string" || command.trim() === "") {
        throw new ConfigError(`factory.toml: gates[${index}] needs a non-empty command`)
      }
      return { name, command }
    })
  }

  const models = raw.models
  if (models !== undefined) {
    if (typeof models !== "object" || models === null || Array.isArray(models)) {
      throw new ConfigError("factory.toml: models must be a table")
    }
    const spawn = (models as Record<string, unknown>).spawn
    if (spawn !== undefined && typeof spawn !== "boolean") {
      throw new ConfigError("factory.toml: models.spawn must be a boolean")
    }
    let roleConfigured = false
    for (const role of MODEL_KEYS) {
      const value = (models as Record<string, unknown>)[role]
      if (value === undefined) continue
      if (typeof value !== "string" || !/^[a-z0-9._-]+\/[a-z0-9._-]+(#.+)?$/i.test(value)) {
        throw new ConfigError(`factory.toml: models.${role} must be a 'provider/model' id (optional '#variant')`)
      }
      config.models[role] = value
      roleConfigured = true
    }
    // Role subagent sessions spend tokens outside the invoking conversation,
    // invisible to the user, so they are opt-in: a configured role refuses to
    // load until `spawn = true` acknowledges that spend.
    if (roleConfigured && spawn !== true) {
      throw new ConfigError(
        "factory.toml: [models] roles require spawn = true — role subagent sessions run outside this conversation and spend tokens invisibly; leave the roles unset to keep every turn visible here, or opt in explicitly with `spawn = true`",
      )
    }
    config.models.spawn = spawn === true
    // Unknown roles inside [models] are ignored, like any obsolete key.
  }

  return config
}

export function defaultFactoryConfig(): FactoryConfig {
  return parseFactoryConfig("")
}