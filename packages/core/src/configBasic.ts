import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  GATE_SLOTS_CONFIG_KEY,
  LAND_STRATEGY_CONFIG_KEY,
} from "./commandText.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { isPositiveSafeInteger } from "./record.ts"
import { type FactoryConfig, LAND_STRATEGIES, type LandStrategy } from "./types.ts"

/** Refusal text naming every accepted `land_strategy`, shared by parsing and editing. */
const LAND_STRATEGY_REQUIREMENT = `${LAND_STRATEGY_CONFIG_KEY} must be ${LAND_STRATEGIES.map((s) => `'${s}'`).join(" or ")}`

/** Whether `value` names an accepted land strategy (exact members only, never inherited names). */
function isLandStrategy(value: unknown): value is LandStrategy {
  return typeof value === "string" && (LAND_STRATEGIES as readonly string[]).includes(value)
}

function applyBasicSettings(raw: Record<string, unknown>, config: FactoryConfig): void {
  applyBaseBranch(raw.base_branch, config)
  applyLandStrategy(raw.land_strategy, config)
  applyConcurrency(raw.concurrency, config)
  applyGateSlots(raw.gate_slots, config)
  const required = raw.require_unattended_integration_gate
  if (required !== undefined) {
    if (typeof required !== "boolean") {
      throw new Error("factory.toml: require_unattended_integration_gate must be a boolean")
    }
    config.requireUnattendedIntegrationGate = required
  }
  validateTaskGrainSetting(raw.task_grain)
}

/**
 * The number of gate executions allowed at once. It bounds the whole process,
 * so parallel agents queue for the free slots instead of racing to run their
 * gates at the same time.
 */
function applyGateSlots(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isPositiveSafeInteger(value)) {
    throw new Error(`factory.toml: ${GATE_SLOTS_CONFIG_KEY} must be an integer >= 1`)
  }
  config.gateSlots = value
}

/** Matches characters no Git ref name, and so no configured base branch, can contain. */
const CONTROL_CHARACTER = /\p{Cc}/u

/**
 * Describe why a value cannot be a configured base branch, shared by the
 * parser and the settings editor so both refuse exactly the same names.
 * Git ref names cannot carry surrounding whitespace or control characters;
 * accepting either would make later branch comparisons fail with misleading
 * checkout errors.
 * @returns The refusal reason, or `undefined` when the value is acceptable.
 */
function baseBranchProblem(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return `${BASE_BRANCH_CONFIG_KEY} must be a string`
  }
  if (value === "") {
    return `${BASE_BRANCH_CONFIG_KEY} must not be empty`
  }
  if (CONTROL_CHARACTER.test(value)) {
    return `${BASE_BRANCH_CONFIG_KEY} must not contain control characters`
  }
  if (value !== value.trim()) {
    return `${BASE_BRANCH_CONFIG_KEY} must not have leading or trailing whitespace`
  }
  return undefined
}

function applyBaseBranch(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  const problem = baseBranchProblem(value)
  if (problem !== undefined) {
    throw new Error(`factory.toml: ${problem}`)
  }
  config.baseBranch = value as string
}

function applyLandStrategy(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isLandStrategy(value)) {
    throw new Error(`factory.toml: ${LAND_STRATEGY_REQUIREMENT}`)
  }
  config.landStrategy = value
}

/** The most concurrent subagents the running host allows, or undefined when it sets no ceiling. */
interface ConcurrencyCeilingRegistry {
  ceiling: number | undefined
}

const CONCURRENCY_CEILING_REGISTRY = "factoryConcurrencyCeiling"

/**
 * Sets the concurrent subagent ceiling `concurrency` may not exceed for the running host. The host
 * that runs roles as subagents (the direct host's default is 20) sets it at load; an absent ceiling
 * imposes no limit, so a host with no such cap accepts any positive integer.
 */
function setHostConcurrencyCeiling(ceiling: number | undefined): void {
  reloadSafeRegistry<ConcurrencyCeilingRegistry>(CONCURRENCY_CEILING_REGISTRY, () => ({
    ceiling: undefined,
  })).ceiling = ceiling
}

function applyConcurrency(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isPositiveSafeInteger(value)) {
    throw new Error(`factory.toml: ${CONCURRENCY_CONFIG_KEY} must be an integer >= 1`)
  }
  const { ceiling } = reloadSafeRegistry<ConcurrencyCeilingRegistry>(
    CONCURRENCY_CEILING_REGISTRY,
    () => ({ ceiling: undefined }),
  )
  if (ceiling !== undefined && value > ceiling) {
    throw new Error(
      `factory.toml: ${CONCURRENCY_CONFIG_KEY} ${value} is above the host's ${ceiling} concurrent subagent ceiling`,
    )
  }
  config.concurrency = value
}

/**
 * `task_grain` is an authoring concern this plugin does not enforce; it is
 * accepted for compatibility and still validated so a typo fails closed.
 */
const TASK_GRAINS = ["intern", "standard", "coarse"] as const

function validateTaskGrainSetting(value: unknown): void {
  if (value !== undefined && !(TASK_GRAINS as readonly unknown[]).includes(value)) {
    const quoted = TASK_GRAINS.map((grain) => `'${grain}'`)
    const listed = `${quoted.slice(0, -1).join(", ")}, or ${quoted.at(-1)}`
    throw new Error(`factory.toml: task_grain must be ${listed}`)
  }
}

export {
  applyBasicSettings,
  baseBranchProblem,
  isLandStrategy,
  LAND_STRATEGY_REQUIREMENT,
  setHostConcurrencyCeiling,
}
