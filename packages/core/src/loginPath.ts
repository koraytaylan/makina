/**
 * Reads the user's interactive login-shell `PATH` so gates and role shells find
 * the tools a shell profile adds; `packages/core/src/runShell.ts` supplies the Bash runner,
 * since every subprocess starts there.
 */
import { randomUUID } from "node:crypto"
import { delimiter } from "node:path"
import { BASH_PROGRAM, shellQuote } from "./execution.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalEvent } from "./journal.ts"
import type { ShellResult } from "./runShellResult.ts"

/** Runs a Bash command under a deadline and resolves to its result, which the runner itself records nowhere. */
type CaptureShell = (command: string, timeoutMs: number) => Promise<ShellResult>

/** Deadline for reading the user's login-shell `PATH`, resolved once per process. */
const LOGIN_PATH_TIMEOUT_MS = 10_000
/** The environment variable that names the command search path. */
const SEARCH_PATH_VARIABLE = "PATH"
/** How `env -0` prints the search path variable. */
const PATH_ASSIGNMENT = `${SEARCH_PATH_VARIABLE}=`
/** The NUL-separated entries `output` holds between two `marker`s; none when it is not framed by them. */
function framedEntries(output: string, marker: string): string[] {
  const start = output.indexOf(marker)
  const end = output.indexOf(marker, start + marker.length)
  if (start === -1 || end === -1) {
    return []
  }
  return output
    .slice(start + marker.length, end)
    .split("\0")
    .filter((entry) => entry !== "")
}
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
  resolution.path ??= loginShellPath(environment.SHELL || BASH_PROGRAM, capture)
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
 * join a quoted list with spaces. The answer is the person's whole login
 * environment, so the journal gets the command, its exit status and how many
 * variables it printed, never its output.
 */
export async function loginShellPath(
  shell: string,
  capture: CaptureShell,
): Promise<string | undefined> {
  const marker = randomUUID()
  const command = `exec ${shellQuote(shell)} -ilc 'printf %s ${marker}; env -0; printf %s ${marker}'`
  const started = Date.now()
  const { output, ...status } = await capture(command, LOGIN_PATH_TIMEOUT_MS)
  const entries = framedEntries(output, marker)
  journalEvent("shell", {
    command,
    ms: Date.now() - started,
    ...status,
    variablesRead: entries.length,
  })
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
