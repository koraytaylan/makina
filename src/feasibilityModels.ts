import { MODEL_ROLES, type ModelRole } from "./configModels.ts"
import type { ModelGrammar } from "./sessionShapes.ts"
import type { FactoryConfig } from "./types.ts"

/**
 * Host catalog lookup for a model reference in `root`; an optional `signal`
 * bounds the request. It never selects a replacement model.
 */
type ReadinessModelLookup = (model: string, root: string, signal?: AbortSignal) => Promise<boolean>

/**
 * Refusal for a factory.toml role model the host catalog lacks; every admission
 * path names the entry with this wording and never substitutes another model.
 */
function configuredModelRefusal(role: ModelRole, value: string, grammar: ModelGrammar): string {
  return grammar.unavailable(role, value)
}

/** Host inputs of a configured-model check: the grammar that words a refusal and the catalog lookup. */
interface ModelIssueOptions {
  readonly grammar: ModelGrammar
  readonly modelExists?: ReadinessModelLookup
  readonly signal?: AbortSignal
  /** The host drives its stages, so `models.orchestrator` names no role and is not looked up. */
  readonly drivesStages?: true
}

/**
 * The refusal for the first configured role model, in {@link MODEL_ROLES}
 * order, that the host catalog lacks; unset roles are not looked up and no
 * lookup means no refusal. `signal` reaches every catalog lookup, so a stop
 * cancels in-flight requests and rejects with the abort reason, never a refusal.
 */
async function configuredModelIssue(
  root: string,
  config: FactoryConfig,
  { grammar, modelExists, signal, drivesStages }: ModelIssueOptions,
): Promise<string | undefined> {
  if (!modelExists) {
    return undefined
  }
  signal?.throwIfAborted()
  const roles = MODEL_ROLES.filter((role) => !(drivesStages && role === "orchestrator"))
  const invalidRole = (
    await Promise.all(
      roles.map(async (role) => {
        const value = config.models[role]
        if (!value) {
          return
        }
        if (await modelExists(value, root, signal)) {
          return
        }
        return { role, value }
      }),
    )
  ).find((result) => result !== undefined)
  signal?.throwIfAborted()
  return invalidRole && configuredModelRefusal(invalidRole.role, invalidRole.value, grammar)
}

export type { ReadinessModelLookup }
export { configuredModelIssue, configuredModelRefusal }
