/**
 * Reads the user's interactive login-shell `PATH` so gates and role shells find
 * the tools a shell profile adds; `src/runShell.ts` supplies the Bash runner,
 * since every subprocess starts there.
 */
import { randomUUID } from "node:crypto"
import { delimiter } from "node:path"
import { reloadSafeRegistry } from "./hostRegistry.ts"

/** Runs a Bash command under a deadline and resolves to its combined output. */
type CaptureShell = (command: string, timeoutMs: number) => Promise<string>

/** Deadline for reading the user's login-shell `PATH`, resolved once per process. */
const LOGIN_PATH_TIMEOUT_MS = 10_000
/** The environment variable that names the command search path. */
const SEARCH_PATH_VARIABLE = "PATH"
/** How `env -0` prints the search path variable. */
const PATH_ASSIGNMENT = `${SEARCH_PATH_VARIABLE}=`
/** The shell assumed when the environment names none. */
const DEFAULT_SHELL = "/bin/bash"
/** Process-wide registry key of the memoized login-shell `PATH`. */
export const LOGIN_PATH_REGISTRY_KEY = "login-path"

/**
 * The `PATH` overlay for gates and role shells: the user's login-shell `PATH`,
 * read once per process, followed by the entries of `environment.PATH` it
 * lacks. A host started outside a login session (for example as a background
 * service) inherits a `PATH` without the tools a shell profile adds (nvm, Bun,
 * Cargo), so a proof passing in the user's terminal would otherwise exit 127.
 * When the shell cannot be read, the overlay is empty and `environment.PATH` applies.
 */
export async function loginPathVariables(
  environment: NodeJS.ProcessEnv,
  capture: CaptureShell,
): Promise<Record<string, string>> {
  const resolution = reloadSafeRegistry<{ path?: Promise<string | undefined> }>(
    LOGIN_PATH_REGISTRY_KEY,
    () => ({}),
  )
  resolution.path ??= loginShellPath(environment.SHELL || DEFAULT_SHELL, capture)
  const login = await resolution.path
  if (login === undefined) {
    return {}
  }
  const merged = mergedSearchPath(login, environment[SEARCH_PATH_VARIABLE] ?? "")
  return Object.fromEntries([[SEARCH_PATH_VARIABLE, merged]])
}

/**
 * Read `PATH` from `shell` started as an interactive login shell, which runs
 * the user's profile and rc files; undefined when it fails, times out or prints
 * no usable answer. The NUL-separated environment is framed by a random marker
 * so profile output or job-control warnings can never be mistaken for it, and
 * `env -0` is used rather than echoing `"$PATH"` because shells such as fish
 * join a quoted list with spaces.
 */
export async function loginShellPath(
  shell: string,
  capture: CaptureShell,
): Promise<string | undefined> {
  const marker = randomUUID()
  const quoted = `'${shell.replaceAll("'", "'\\''")}'`
  const output = await capture(
    `exec ${quoted} -ilc 'printf %s ${marker}; env -0; printf %s ${marker}'`,
    LOGIN_PATH_TIMEOUT_MS,
  )
  const start = output.indexOf(marker)
  const end = output.indexOf(marker, start + marker.length)
  if (start === -1 || end === -1) {
    return undefined
  }
  const entries = output.slice(start + marker.length, end).split("\0")
  const path = entries.find((entry) => entry.startsWith(PATH_ASSIGNMENT))
  if (path === undefined || path === PATH_ASSIGNMENT) {
    return undefined
  }
  return path.slice(PATH_ASSIGNMENT.length)
}

/** `primary`'s entries in order, then `secondary`'s missing ones; empty entries are dropped. */
export function mergedSearchPath(primary: string, secondary: string): string {
  const entries = [...primary.split(delimiter), ...secondary.split(delimiter)]
  return [...new Set(entries.filter((entry) => entry !== ""))].join(delimiter)
}
