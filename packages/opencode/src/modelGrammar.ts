/**
 * OpenCode's `provider/model[#variant]` model grammar and its session-create
 * shape. Core only asks a host grammar whether a reference is well formed; this
 * module is the one place that splits the reference into OpenCode's record.
 */

import { refusalOf } from "@makina/core/errorMessage.ts"
import { PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { modelReferencePattern } from "@makina/core/patterns.ts"
import type { ModelGrammar } from "@makina/core/sessionShapes.ts"

/** A parsed `provider/model[#variant]` reference, as OpenCode's session-create model field. */
export interface ModelRef {
  [PROVIDER_ID_KEY]: string
  id: string
  variant?: string
}

/** Parse a `provider/model` (optional `#variant`) id into a session Model.Ref. */
export function parseModelRef(model: string): ModelRef {
  if (!modelReferencePattern.test(model)) {
    throw new Error("model must be a provider/model id (optional #variant)")
  }
  const slash = model.indexOf("/")
  const providerId = model.slice(0, slash)
  const rest = model.slice(slash + 1)
  const [id, variant] = rest.split("#", 2)
  if (variant) {
    return { [PROVIDER_ID_KEY]: providerId, id, variant }
  }
  return { [PROVIDER_ID_KEY]: providerId, id }
}

/** The OpenCode grammar core consults for role models, the main chat's selection and refusals. */
export const OPENCODE_MODEL_GRAMMAR: ModelGrammar = {
  accepts: (reference) => modelReferencePattern.test(reference),
  invalid: (label, value) =>
    refusalOf(`${label} "${value}" is not a provider/model id (optional #variant)`),
  unavailable: (role, value) =>
    refusalOf(
      `factory.toml models.${role} = "${value}" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own`,
    ),
}
