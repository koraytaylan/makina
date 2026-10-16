import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "smol-toml"
import { modelReferencePattern } from "./patterns.ts"
import { MAX_GATE_TIMEOUT_MS } from "./runShell.ts"
import type { FactoryConfig } from "./types.ts"

/** Invalid TOML or a known setting that violates the factory configuration contract. */
export class ConfigError extends Error {}

/** Only a missing config uses defaults; unreadable files must never be treated as empty. */
export function readFactoryConfigText(root: string): Promise<string> {
  return readFile(join(root, ".makina", "factory.toml"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return ""
    },
  )
}

const CAP_KEYS = [
  "gate_iterations",
  "reviewer_iterations",
  "developer_retries",
  "agent_retries",
  "agent_retry_backoff_ms",
  "plan_critic_iterations",
  "integration_review_iterations",
] as const

/** Roles that may carry a configured subagent model in `[models]`. */
const MODEL_KEYS = ["orchestrator", "developer", "reviewer", "architect"] as const

/**
 * Parse `.makina/factory.toml` text into a validated config. Unknown keys —
 * obsolete keys left over from an older schema — are ignored so existing
 * config files survive schema changes; known keys fail closed.
 */
export function parseFactoryConfig(text: string): FactoryConfig {
  const raw = parseToml(text)
  const config = initialConfig()
  applyBasicSettings(raw, config)
  applyCaps(raw.caps, config)
  applyGates(raw.gates, config)
  applyModels(raw.models, config)
  return config
}

function initialConfig(): FactoryConfig {
  return {
    baseBranch: "develop",
    landStrategy: "squash",
    concurrency: 1,
    taskGrain: "intern",
    gateIterations: 5,
    reviewerIterations: 3,
    developerRetries: 3,
    agentRetries: 3,
    agentRetryBackoffMs: 500,
    planCriticIterations: 3,
    integrationReviewIterations: 3,
    gates: [{ name: "true", command: "true" }],
    models: {},
  }
}

function parseToml(text: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>
  } catch (error) {
    throw new ConfigError(`factory.toml is not valid TOML: ${(error as Error).message}`)
  }
}

function applyBasicSettings(raw: Record<string, unknown>, config: FactoryConfig): void {
  applyBaseBranch(raw.base_branch, config)
  applyLandStrategy(raw.land_strategy, config)
  applyConcurrency(raw.concurrency, config)
  applyTaskGrain(raw.task_grain, config)
}

function applyBaseBranch(value: unknown, config: FactoryConfig): void {
  const baseBranch = value
  if (baseBranch !== undefined && typeof baseBranch !== "string") {
    throw new ConfigError("factory.toml: base_branch must be a string")
  }
  if (typeof baseBranch === "string") {
    if (baseBranch.trim() === "") {
      throw new ConfigError("factory.toml: base_branch must not be empty")
    }
    config.baseBranch = baseBranch
  }
}

function applyLandStrategy(value: unknown, config: FactoryConfig): void {
  const landStrategy = value
  if (landStrategy !== undefined && landStrategy !== "squash" && landStrategy !== "merge") {
    throw new ConfigError("factory.toml: land_strategy must be 'squash' or 'merge'")
  }
  if (landStrategy === "squash" || landStrategy === "merge") {
    config.landStrategy = landStrategy
  }
}

function applyConcurrency(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError("factory.toml: concurrency must be an integer >= 1")
  }
  config.concurrency = value
}

function applyTaskGrain(value: unknown, config: FactoryConfig): void {
  if (value !== undefined && value !== "intern" && value !== "standard" && value !== "coarse") {
    throw new ConfigError("factory.toml: task_grain must be 'intern', 'standard', or 'coarse'")
  }
  if (value === "intern" || value === "standard" || value === "coarse") {
    config.taskGrain = value
  }
}

function applyCaps(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError("factory.toml: caps must be a table")
  }
  const caps = value as Record<string, unknown>
  const apply = (tomlKey: (typeof CAP_KEYS)[number], target: keyof FactoryConfig): void => {
    const cap = caps[tomlKey]
    if (cap === undefined) {
      return
    }
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1) {
      throw new ConfigError(`factory.toml: caps.${tomlKey} must be an integer >= 1`)
    }
    ;(config as unknown as Record<string, number>)[target] = cap
  }
  apply("gate_iterations", "gateIterations")
  apply("reviewer_iterations", "reviewerIterations")
  apply("developer_retries", "developerRetries")
  apply("agent_retries", "agentRetries")
  apply("agent_retry_backoff_ms", "agentRetryBackoffMs")
  apply("plan_critic_iterations", "planCriticIterations")
  apply("integration_review_iterations", "integrationReviewIterations")
}

/** Validate a shell gate before binding it to host-owned execution. */
export function parseGate(
  gate: unknown,
  index: number,
  where = "factory.toml: gates",
): FactoryConfig["gates"][number] {
  if (typeof gate !== "object" || gate === null) {
    throw new ConfigError(`${where}[${index}] must be a table`)
  }
  const { name, command, timeout_ms: timeoutMs, scope, inputs } = gate as Record<string, unknown>
  if (typeof name !== "string" || name.trim() === "") {
    throw new ConfigError(`${where}[${index}] needs a non-empty name`)
  }
  if (typeof command !== "string" || command.trim() === "") {
    throw new ConfigError(`${where}[${index}] needs a non-empty command`)
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_GATE_TIMEOUT_MS)
  ) {
    throw new ConfigError(
      `${where}[${index}].timeout_ms must be an integer from 1 to ${MAX_GATE_TIMEOUT_MS}`,
    )
  }
  validateGateScope(scope, index, where)
  if (inputs !== undefined && !validGateInputs(inputs)) {
    throw new ConfigError(
      `${where}[${index}].inputs must be non-empty repo-relative globs without parent traversal`,
    )
  }
  return {
    name,
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs: Number(timeoutMs) }),
    ...(scope === undefined ? {} : { scope }),
    ...(inputs === undefined ? {} : { inputs: inputs as string[] }),
  }
}

function validateGateScope(
  scope: unknown,
  index: number,
  where: string,
): asserts scope is "task" | "integration" | undefined {
  if (scope !== undefined && scope !== "task" && scope !== "integration") {
    throw new ConfigError(`${where}[${index}].scope must be task or integration`)
  }
}

const PARENT_INPUT_PATTERN = /(?:^|[/{,])\.\.(?:[/},]|$)/u

function validGateInputs(inputs: unknown): inputs is string[] {
  return (
    Array.isArray(inputs) &&
    inputs.length > 0 &&
    inputs.every(
      (input) =>
        typeof input === "string" &&
        input.trim() !== "" &&
        !input.startsWith("/") &&
        !PARENT_INPUT_PATTERN.test(input) &&
        !input.includes("\\") &&
        !input.startsWith("!"),
    )
  )
}

function applyGates(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError("factory.toml: [[gates]] must be a non-empty array")
  }
  config.gates = value.map((gate, index) => parseGate(gate, index))
  if (new Set(config.gates.map((gate) => gate.name)).size !== config.gates.length) {
    throw new ConfigError("factory.toml: gates must have unique names")
  }
}

function applyModels(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError("factory.toml: models must be a table")
  }
  const models = value as Record<string, unknown>
  const spawn = models.spawn
  if (spawn !== undefined && typeof spawn !== "boolean") {
    throw new ConfigError("factory.toml: models.spawn must be a boolean")
  }
  for (const role of MODEL_KEYS) {
    const model = models[role]
    if (model === undefined) {
      continue
    }
    if (typeof model !== "string" || !modelReferencePattern.test(model)) {
      throw new ConfigError(
        `factory.toml: models.${role} must be a 'provider/model' id (optional '#variant')`,
      )
    }
    config.models[role] = model
  }
  // Retain the legacy key for compatibility; implementation roles always delegate.
  config.models.spawn = spawn === true
}

/** Return a fresh default configuration, including independent gate and model objects. */
export function defaultFactoryConfig(): FactoryConfig {
  return parseFactoryConfig("")
}
