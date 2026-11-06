/** Isolated build environments of role children: creation, host binding and disposal. */

import { executionEnvironment } from "./execution.ts"
import { PATH_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { cargoShimPath } from "./roleCargo.ts"
import { checkoutOnlyVariables, confinesToCheckout } from "./roleCheckoutOnly.ts"
import { executionPathVariables } from "./runShell.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  type SpawnOptions,
} from "./sessions.ts"
import { clearVerification } from "./verification.ts"

const roleEnvironments = new WeakMap<SessionApi, Map<string, () => Promise<void>>>()

async function isolateRoleEnvironment(
  api: SessionApi,
  isolate: NonNullable<SessionApi["environment"]>,
  sessionId: string,
  options: Pick<
    SpawnOptions,
    "directory" | "permissions" | "toolchains" | "readable" | "stepLimit"
  >,
): Promise<void> {
  const { directory } = options
  const environment = await executionEnvironment(directory)
  const environments = roleEnvironments.get(api) ?? new Map<string, () => Promise<void>>()
  roleEnvironments.set(api, environments)
  environments.set(sessionId, environment.dispose)
  // Role shells search the same login-shell PATH as host gates, so a proof a role reruns finds the same tools.
  const variables: Record<string, string> = {
    ...environment.variables,
    ...(await executionPathVariables()),
    ...checkoutOnlyVariables(options),
  }
  if (!confinesToCheckout(options.permissions)) {
    variables[PATH_KEY] = await cargoShimPath(directory, variables[PATH_KEY])
  }
  await boundedHostRequest(
    (signal) =>
      isolate(
        {
          [SESSION_ID_FIELD]: sessionId,
          variables,
          checkout: directory,
          checkoutOnly: confinesToCheckout(options.permissions),
          stepLimit: options.stepLimit,
        },
        { signal },
      ),
    HOST_REQUEST_TIMEOUT_MS,
  )
}

async function disposeRoleEnvironment(api: SessionApi, sessionId: string): Promise<void> {
  clearVerification(sessionId)
  try {
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
  } finally {
    // The registry entry goes first, so a failing host call or dispose callback never leaks it.
    const dispose = roleEnvironments.get(api)?.get(sessionId)
    roleEnvironments.get(api)?.delete(sessionId)
    await dispose?.()
  }
}

export { disposeRoleEnvironment, isolateRoleEnvironment }
