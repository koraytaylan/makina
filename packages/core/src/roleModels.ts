/** Role model pinning: each role's override, else the invoking chat's selected model. */

import type { ModelRole } from "./configModels.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { configuredModelRefusal } from "./feasibilityModels.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS, type SessionApi } from "./sessions.ts"

/** Read the selected parent model without ever falling back to a catalog default. */
async function selectedSessionModel(
  api: SessionApi,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  const info = await boundedHostRequest(
    (requestSignal) => api.get({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    signal,
  )
  if (info.model === undefined) {
    throw new Error(
      "refused: select a model in the main chat; unset Makina roles inherit that selection",
    )
  }
  if (!api.modelGrammar.accepts(info.model)) {
    throw new Error(
      `${api.modelGrammar.invalid("the main chat's selected model", info.model)}; select a valid model in the main chat — unset Makina roles inherit that selection`,
    )
  }
  return info.model
}

/**
 * Pin each listed role to its override, else the invoking chat's selected model
 * (variant included). The selection is read only when some role inherits it, so a
 * fully pinned set never refuses for a missing selection; each distinct model is
 * checked once and no role ever falls back to a catalog default.
 * @throws {Error} A `refused:` error for a missing selection or an unavailable model;
 * an unavailable configured override names its factory.toml entry.
 */
async function resolveRoleModels<Role extends ModelRole>(options: {
  api: SessionApi
  sessionId: string
  signal?: AbortSignal
  roles: readonly Role[]
  overrides: Partial<Record<Role, string>>
  available: (model: string) => Promise<boolean>
}): Promise<Record<Role, string>> {
  const { roles, overrides } = options
  let inherited: string
  if (roles.some((role) => !overrides[role])) {
    inherited = await selectedSessionModel(options.api, options.sessionId, options.signal)
  } else {
    inherited = ""
  }
  const models = Object.fromEntries(
    roles.map((role) => [role, overrides[role] ?? inherited]),
  ) as Record<Role, string>
  await Promise.all(
    [...new Set(roles.map((role) => models[role]))].map(async (model) => {
      if (!(await options.available(model))) {
        const pinned = roles.find((role) => overrides[role] === model)
        if (pinned) {
          throw new Error(configuredModelRefusal(pinned, model, options.api.modelGrammar))
        }
        const named = roles.filter((role) => models[role] === model).join("/")
        throw new Error(
          `refused: ${named} model ${model} is unavailable; select an available main-chat model or ${named} override`,
        )
      }
    }),
  )
  return models
}

export { resolveRoleModels, selectedSessionModel }
