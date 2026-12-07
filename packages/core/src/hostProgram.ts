/**
 * What the host needs to run a program that holds a person's credentials (`gh`, `security`,
 * `secret-tool`) as a system program: where to find it, and the few variables it reads to find the
 * login or the keychain, and nothing else of the host's environment.
 */
import {
  DBUS_SESSION_BUS_ADDRESS_KEY,
  DISPLAY_KEY,
  GH_CONFIG_DIR_KEY,
  HOME_KEY,
  PATH_KEY,
  TMPDIR_KEY,
  WAYLAND_DISPLAY_KEY,
  XAUTHORITY_KEY,
  XDG_CONFIG_HOME_KEY,
  XDG_RUNTIME_DIR_KEY,
} from "./externalKeys.ts"
import type { HostEnvironment } from "./hostEnvironment.ts"
import { mergedSearchPath } from "./loginPath.ts"
import { type ProgramOptions, type ProgramRun, runProgram } from "./runProgram.ts"
import { executionPathVariables } from "./runShell.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"

/** The longest such a program may take; it reads a keyring or a file and answers at once. */
const CREDENTIAL_PROGRAM_TIMEOUT_MS = 10_000
/** The most such a program may write, stdout and stderr together; a token is far shorter. */
const CREDENTIAL_PROGRAM_MAX_BYTES = 4096
/** The variables such a program reads to find its login or keychain. */
const CREDENTIAL_VARIABLES = [
  PATH_KEY,
  HOME_KEY,
  TMPDIR_KEY,
  XDG_CONFIG_HOME_KEY,
  XDG_RUNTIME_DIR_KEY,
  GH_CONFIG_DIR_KEY,
  DBUS_SESSION_BUS_ADDRESS_KEY,
] as const

/** The longest a program that waits for a person may take: a dialog is answered, or left, within minutes. */
const INTERACTIVE_PROGRAM_TIMEOUT_MS = 300_000
/** The variables a dialog of a Linux desktop needs besides those: where the display is. */
const DISPLAY_VARIABLES = [DISPLAY_KEY, WAYLAND_DISPLAY_KEY, XAUTHORITY_KEY] as const

/** What the lookup and the run of a credential program are made through; a test states its own. */
interface ProgramPorts {
  /** The login shell's `PATH`, or an empty one when it cannot be read. */
  readonly loginPath: () => Promise<string>
  readonly run: (
    executable: string,
    args: readonly string[],
    options: ProgramOptions,
  ) => Promise<ProgramRun>
}

const DEFAULT_PROGRAM_PORTS: ProgramPorts = {
  loginPath: async () => {
    const variables: Partial<Record<string, string>> = await executionPathVariables()
    return variables[PATH_KEY] ?? ""
  },
  run: runProgram,
}

/** `name`'s absolute path on the host's `PATH`, else on the login shell's; undefined when neither has it. */
async function findHostProgram(
  name: string,
  environment: HostEnvironment,
  ports: ProgramPorts,
): Promise<string | undefined> {
  const own = environment[PATH_KEY] ?? ""
  const found = Bun.which(name, { [PATH_KEY]: own })
  if (found !== null) {
    return found
  }
  return (
    Bun.which(name, { [PATH_KEY]: mergedSearchPath(own, await ports.loginPath()) }) ?? undefined
  )
}

/**
 * The environment such a program runs in: only the variables of {@link CREDENTIAL_VARIABLES} the
 * host has, and none the settings name for a service's token, like every environment the host gives
 * a process it starts.
 */
function credentialVariables(
  environment: HostEnvironment,
  names: readonly string[] = CREDENTIAL_VARIABLES,
): Record<string, string> {
  const variables: Record<string, string> = {}
  for (const name of names) {
    const value = environment[name]
    if (value !== undefined) {
      variables[name] = value
    }
  }
  return Object.fromEntries(
    Object.entries(withoutServiceSecrets(variables)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

/** How such a program runs: its environment, its deadline and its byte bound, and the input it reads. */
function credentialProgramOptions(environment: HostEnvironment, input?: string): ProgramOptions {
  const options = {
    variables: credentialVariables(environment),
    timeoutMs: CREDENTIAL_PROGRAM_TIMEOUT_MS,
    maxBytes: CREDENTIAL_PROGRAM_MAX_BYTES,
  }
  if (input === undefined) {
    return options
  }
  return { ...options, input }
}

/** How a program that asks the person something runs: the credential variables and the display, and a deadline a person can meet. */
function interactiveProgramOptions(environment: HostEnvironment): ProgramOptions {
  return {
    variables: credentialVariables(environment, [...CREDENTIAL_VARIABLES, ...DISPLAY_VARIABLES]),
    timeoutMs: INTERACTIVE_PROGRAM_TIMEOUT_MS,
    maxBytes: CREDENTIAL_PROGRAM_MAX_BYTES,
  }
}

export type { ProgramPorts }
export {
  credentialProgramOptions,
  DEFAULT_PROGRAM_PORTS,
  findHostProgram,
  interactiveProgramOptions,
}
