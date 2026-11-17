/** Isolated build environments of role children: creation, host binding and disposal. */

import { appendDiagnostic } from "./diagnostics.ts"
import { executionEnvironment } from "./execution.ts"
import { PATH_KEY, SESSION_ID_FIELD, TMPDIR_KEY } from "./externalKeys.ts"
import { cargoShimPath } from "./roleCargo.ts"
import { checkoutOnlyVariables, confinesToCheckout } from "./roleCheckoutOnly.ts"
import { reapProcesses } from "./runProcessReap.ts"
import { executionPathVariables } from "./runShell.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  type SpawnOptions,
} from "./sessions.ts"
import { clearVerification } from "./verification.ts"

/** What a role's environment keeps until it is disposed: its disposal and its private scratch directory. */
interface RoleEnvironmentRecord {
  readonly dispose: () => Promise<void>
  /** The role's `TMPDIR`; every process the role starts carries it, so disposal can find them. */
  readonly scratch: string
}

const roleEnvironments = new WeakMap<SessionApi, Map<string, RoleEnvironmentRecord>>()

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
  const environments = roleEnvironments.get(api) ?? new Map<string, RoleEnvironmentRecord>()
  roleEnvironments.set(api, environments)
  environments.set(sessionId, { dispose: environment.dispose, scratch: environment.scratch })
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

/**
 * Dispose of a role's environment. Before its scratch directory is removed, every process still carrying that
 * `TMPDIR` is killed: a role that finishes must not leave a background shell or server running, wherever it
 * detached itself to. The registry entry goes first, so a failing host call or sweep never leaks it.
 */
async function disposeRoleEnvironment(api: SessionApi, sessionId: string): Promise<void> {
  clearVerification(sessionId)
  const record = roleEnvironments.get(api)?.get(sessionId)
  roleEnvironments.get(api)?.delete(sessionId)
  try {
    await api.clearEnvironment?.({ [SESSION_ID_FIELD]: sessionId })
  } finally {
    if (record !== undefined) {
      await reapProcesses(
        `role ${sessionId}`,
        { variable: { name: TMPDIR_KEY, value: record.scratch } },
        appendDiagnostic,
      )
    }
    await record?.dispose()
  }
}

export { disposeRoleEnvironment, isolateRoleEnvironment }
