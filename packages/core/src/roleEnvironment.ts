/** Isolated build environments of role children: creation, host binding and disposal. */

import { appendDiagnostic } from "./diagnostics.ts"
import { executionEnvironment } from "./execution.ts"
import { PATH_KEY, SESSION_ID_FIELD, TMPDIR_KEY } from "./externalKeys.ts"
import { type DeadlockWatch, deadlockWatch, stopDeadlocked } from "./processDeadlock.ts"
import { cargoShimPath } from "./roleCargo.ts"
import { checkoutOnlyVariables, confinesToCheckout } from "./roleCheckoutOnly.ts"
import { reapProcesses } from "./runProcessReap.ts"
import { executionPathVariables } from "./runShell.ts"
import { mapSequentially } from "./sequential.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  type SpawnOptions,
} from "./sessions.ts"
import { clearVerification } from "./verification.ts"

/**
 * What a role's environment keeps until it is disposed: its disposal, its private scratch directory and the watch
 * over the processes that carry it.
 */
interface RoleEnvironmentRecord {
  readonly dispose: () => Promise<void>
  /** The role's `TMPDIR`; every process the role starts carries it, so disposal can find them. */
  readonly scratch: string
  /** The deadlock watch over the role's processes, found by that `TMPDIR`. */
  readonly deadlocks: DeadlockWatch
}

const roleEnvironments = new WeakMap<SessionApi, Map<string, RoleEnvironmentRecord>>()

async function isolateRoleEnvironment(
  api: SessionApi,
  isolate: NonNullable<SessionApi["environment"]>,
  sessionId: string,
  options: Pick<
    SpawnOptions,
    "directory" | "permissions" | "toolchains" | "readable" | "stepLimit" | "signal"
  >,
): Promise<void> {
  const { directory } = options
  const environment = await executionEnvironment(directory)
  const environments = roleEnvironments.get(api) ?? new Map<string, RoleEnvironmentRecord>()
  roleEnvironments.set(api, environments)
  environments.set(sessionId, {
    dispose: environment.dispose,
    scratch: environment.scratch,
    deadlocks: deadlockWatch({ variable: { name: TMPDIR_KEY, value: environment.scratch } }),
  })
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
    undefined,
    options.signal,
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

/**
 * Kill each process of the role's that is deadlocked (processDeadlock.ts) and return the host's report of each, for
 * the turn that waits on the role to show; a session with no isolated environment has none. A command that can never
 * finish would otherwise hold the role's turn, or the role polling it, for good, with no bound on time to end it.
 * The note the kill appends to the process's output tells the role why its command ended.
 */
async function stopDeadlockedRoleProcesses(api: SessionApi, sessionId: string): Promise<string[]> {
  const record = roleEnvironments.get(api)?.get(sessionId)
  if (record === undefined) {
    return []
  }
  return mapSequentially(await record.deadlocks.look(), async (found) => {
    const report = await stopDeadlocked(found)
    appendDiagnostic(`role ${sessionId}: ${report}`)
    return report
  })
}

export { disposeRoleEnvironment, isolateRoleEnvironment, stopDeadlockedRoleProcesses }
