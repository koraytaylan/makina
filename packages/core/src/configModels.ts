import { refuseUnknownKeys, tableValue } from "./configTable.ts"
import type { FactoryConfig } from "./types.ts"

/**
 * Roles that may carry a configured subagent model in `[models]`, in the
 * alphabetical order the TUI uses for its role model commands.
 */
const MODEL_ROLES = ["architect", "developer", "reviewer"] as const

/**
 * A `[models]` key of the coordinator the host once ran per task. The host drives every stage
 * itself now, so the key names no role: a settings file that still carries it loads, its value is
 * checked for shape like any other and then not retained.
 */
const RETIRED_MODEL_ROLE = "orchestrator"

const MODEL_KEYS = [...MODEL_ROLES, "spawn", RETIRED_MODEL_ROLE] as const

/** One factory role whose model override can be configured independently. */
type ModelRole = (typeof MODEL_ROLES)[number]

/** Longest model reference a factory.toml [models] entry may hold. */
const MAX_CONFIGURED_MODEL_LENGTH = 96
/**
 * Shape every model reference shares, whichever host reads it: printable, unspaced text. The host
 * grammar (SessionApi.modelGrammar: provider/model#variant or model#effort) is enforced where the
 * reference is used, so an unusable reference is refused before any role starts or model is spent.
 */
const configuredModelPattern = new RegExp(`^[!-~]{1,${MAX_CONFIGURED_MODEL_LENGTH}}$`, "u")

function applyModels(value: unknown, config: FactoryConfig): void {
  const models = tableValue(value, "models")
  if (models === undefined) {
    return
  }
  refuseUnknownKeys(models, "models", MODEL_KEYS)
  // Legacy key: validated so a malformed value still fails closed, but implementation
  // roles always delegate, so its value is not retained.
  const { spawn } = models
  if (spawn !== undefined && typeof spawn !== "boolean") {
    throw new Error("factory.toml: models.spawn must be a boolean")
  }
  for (const role of MODEL_ROLES) {
    const model = configuredModel(models, role)
    if (model !== undefined) {
      config.models[role] = model
    }
  }
  configuredModel(models, RETIRED_MODEL_ROLE)
}

/**
 * The model reference `models` holds under `key`, or undefined when it holds none.
 * @throws {Error} When the value is not a model reference.
 */
function configuredModel(models: Record<string, unknown>, key: string): string | undefined {
  const model = models[key]
  if (model === undefined) {
    return undefined
  }
  if (typeof model !== "string" || !configuredModelPattern.test(model)) {
    throw new Error(
      `factory.toml: models.${key} must be a model reference of 1 to ${MAX_CONFIGURED_MODEL_LENGTH} printable characters`,
    )
  }
  return model
}

export type { ModelRole }
export { applyModels, MODEL_ROLES, RETIRED_MODEL_ROLE }
