import { CONCURRENCY_CONFIG_KEY, CONFIG_EDIT_KEYS } from "./commandText.ts"
import { baseBranchProblem, isLandStrategy, LAND_STRATEGY_REQUIREMENT } from "./configBasic.ts"
import { BASE_BRANCH_KEY, LAND_STRATEGY_KEY } from "./externalKeys.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import type { FactoryConfig, LandStrategy } from "./types.ts"

/** Refusal to persist settings whose resulting configuration fails validation. */
class ConfigEditError extends Error {}

/** Editor-owned top-level settings; omitted members preserve their current TOML values. */
interface ConfigValues {
  [BASE_BRANCH_KEY]?: string
  [LAND_STRATEGY_KEY]?: LandStrategy
  concurrency?: number
}

type ConfigEditKey = (typeof CONFIG_EDIT_KEYS)[number]

/**
 * Accept a branch name that can be written as one TOML scalar and matched by
 * later Git comparisons. The TUI trims before writing, so the headless tool
 * must not store surrounding whitespace that no branch name can ever carry.
 * @throws {ConfigEditError} When the value is empty, has surrounding whitespace, or contains control characters.
 */
function validatedBaseBranch(value: unknown): string {
  const problem = baseBranchProblem(value)
  if (problem !== undefined) {
    throw new ConfigEditError(problem)
  }
  return value as string
}

/**
 * Narrow untrusted editor input to typed values, refusing unknown keys and
 * any value whose type could not be emitted as exactly one TOML scalar.
 * @throws {ConfigEditError} When the input is not an object of known, well-typed settings.
 */
function validatedConfigValues(input: unknown): ConfigValues {
  if (!isPlainRecord(input)) {
    throw new ConfigEditError("settings must be an object")
  }
  const unknown = Object.keys(input).find(
    (key) => !(CONFIG_EDIT_KEYS as readonly string[]).includes(key),
  )
  if (unknown !== undefined) {
    throw new ConfigEditError(`unknown setting '${unknown}'`)
  }
  const { base_branch: baseBranch, land_strategy: landStrategy, concurrency } = input
  const result: ConfigValues = {}
  if (baseBranch !== undefined) {
    result.base_branch = validatedBaseBranch(baseBranch)
  }
  if (landStrategy !== undefined) {
    if (!isLandStrategy(landStrategy)) {
      throw new ConfigEditError(LAND_STRATEGY_REQUIREMENT)
    }
    result.land_strategy = landStrategy
  }
  if (concurrency !== undefined) {
    if (!isPositiveSafeInteger(concurrency)) {
      throw new ConfigEditError(`${CONCURRENCY_CONFIG_KEY} must be an integer >= 1`)
    }
    result.concurrency = concurrency
  }
  return result
}

/**
 * The settings the config editor dialog changed relative to the current config: a base branch that
 * differs after trimming, a land strategy that differs, and a concurrency that differs.
 */
function changedSettings(
  config: FactoryConfig,
  baseBranch: string,
  land: LandStrategy,
  concurrency: number | null,
): ConfigValues {
  const values: ConfigValues = {}
  if (baseBranch.trim() !== "" && baseBranch.trim() !== config.baseBranch) {
    values.base_branch = baseBranch.trim()
  }
  if (land !== config.landStrategy) {
    values.land_strategy = land
  }
  if (concurrency !== null && concurrency !== config.concurrency) {
    values.concurrency = concurrency
  }
  return values
}

export type { ConfigEditKey, ConfigValues }
export { ConfigEditError, changedSettings, validatedConfigValues }
