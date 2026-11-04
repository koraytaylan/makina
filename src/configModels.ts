import { isPlainRecord } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

/**
 * Roles that may carry a configured subagent model in `[models]`, in the
 * alphabetical order the TUI uses for its role model commands.
 */
const MODEL_ROLES = ["architect", "developer", "orchestrator", "reviewer"] as const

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

function applyModels(models: unknown, config: FactoryConfig): void {
  if (models === undefined) {
    return
  }
  if (!isPlainRecord(models)) {
    throw new Error("factory.toml: models must be a table")
  }
  // Legacy key: validated so a malformed value still fails closed, but implementation
  // roles always delegate, so its value is not retained.
  const { spawn } = models
  if (spawn !== undefined && typeof spawn !== "boolean") {
    throw new Error("factory.toml: models.spawn must be a boolean")
  }
  for (const role of MODEL_ROLES) {
    const model = models[role]
    if (model !== undefined) {
      if (typeof model !== "string" || !configuredModelPattern.test(model)) {
        throw new Error(
          `factory.toml: models.${role} must be a model reference of 1 to ${MAX_CONFIGURED_MODEL_LENGTH} printable characters`,
        )
      }
      config.models[role] = model
    }
  }
}

export type { ModelRole }
export { applyModels, MODEL_ROLES }
