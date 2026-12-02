/**
 * The one setting that puts roles back on `claude -p`: `MAKINA_ROLE_RUNTIME=process` in the environment the engine
 * starts in, which the user's own settings file gives it and no role can reach. Unset, roles run as subagents. It
 * stands until the process layer is deleted.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { MAKINA_ROLE_RUNTIME_KEY } from "@makina/core/externalKeys.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { subagentCeiling } from "./callAdmission.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "./roleProcessAdmission.ts"

/** The value that runs each role as a process. */
const ROLE_RUNTIME_PROCESS = "process"
/** Characters of a wrong value a refusal quotes. */
const MAX_QUOTED_VALUE_CHARACTERS = 64

/** Whether roles run as processes; a value that means nothing refuses, so a misspelt revert is never taken for none. */
function rolesRunAsProcesses(environment: HostEnvironment = hostEnvironment()): boolean {
  const value = environment[MAKINA_ROLE_RUNTIME_KEY]
  if (!value) {
    return false
  }
  if (value !== ROLE_RUNTIME_PROCESS) {
    throw new Error(
      asRefusal(
        `${MAKINA_ROLE_RUNTIME_KEY} must be unset or ${ROLE_RUNTIME_PROCESS}, not ${excerpt(value, MAX_QUOTED_VALUE_CHARACTERS)}`,
      ),
    )
  }
  return true
}

/** The most roles this engine can run at once: the engine's own cap on processes, or the host's on subagents. */
function roleCeiling(environment: HostEnvironment = hostEnvironment()): number {
  if (rolesRunAsProcesses(environment)) {
    return MAX_CONCURRENT_ROLE_PROCESSES
  }
  return subagentCeiling(environment)
}

export { ROLE_RUNTIME_PROCESS, roleCeiling, rolesRunAsProcesses }
