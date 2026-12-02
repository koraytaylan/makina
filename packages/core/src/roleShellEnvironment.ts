/**
 * How a host replaces a sandboxed shell's environment: bubblewrap reads its environment words from a private file
 * through `--args`, so the values never appear in a command line, where every local user and the host's transcript
 * of the rewritten command would see them.
 */

import { shellQuote } from "./execution.ts"

/** The bubblewrap word that empties a shell's environment before its `--setenv` words (bubblewrap 0.5 or later). */
const CLEAR_ENVIRONMENT_WORD = "--clearenv"

/** The descriptor a sandboxed shell's redirection opens on its environment file, which `--args` reads and closes. */
const ENVIRONMENT_FILE_DESCRIPTOR = 9

/** The NUL-terminated bubblewrap words of a shell's environment file, replacing the environment with exactly `environment`. */
function environmentArguments(environment: Readonly<Record<string, string>>): string {
  const words = [
    CLEAR_ENVIRONMENT_WORD,
    ...Object.entries(environment).flatMap(([name, value]) => ["--setenv", name, value]),
  ]
  return words.map((word) => `${word}\0`).join("")
}

/** The bubblewrap option that reads `environmentFile`; none, so the shell inherits its environment, without a file. */
function environmentFileOption(environmentFile: string | undefined): string {
  if (environmentFile === undefined) {
    return ""
  }
  return ` --args ${ENVIRONMENT_FILE_DESCRIPTOR}`
}

/** The redirection that opens `environmentFile`, which ends the command before bubblewrap runs when it cannot. */
function environmentFileRedirection(environmentFile: string | undefined): string {
  if (environmentFile === undefined) {
    return ""
  }
  return ` ${ENVIRONMENT_FILE_DESCRIPTOR}< ${shellQuote(environmentFile)}`
}

export {
  CLEAR_ENVIRONMENT_WORD,
  environmentArguments,
  environmentFileOption,
  environmentFileRedirection,
}
