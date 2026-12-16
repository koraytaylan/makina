/**
 * How a host replaces a sandboxed shell's environment: bubblewrap reads its environment words from a private file
 * through `--args`, so the values never appear in a command line, where every local user and the host's transcript
 * of the rewritten command would see them. Seatbelt (macOS) has no such option, so there a loader shell inside the
 * sandbox reads the names and values from the same inherited descriptor before it runs the command.
 */

import { shellQuote } from "./execution.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"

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

/** The NUL-terminated names and values of a shell's environment file as the Seatbelt loader reads them, in pairs. */
function environmentPairs(environment: Readonly<Record<string, string>>): string {
  return Object.entries(environment)
    .flat()
    .map((word) => `${word}\0`)
    .join("")
}

/**
 * The loader a Seatbelt sandbox runs first, started with an empty environment: it exports each pair of the
 * environment file from the inherited descriptor, closes the descriptor and replaces itself with the shell
 * (`$1`) running the command (`$2`). What the loader's own shell exported is unexported first, so the shell
 * starts with exactly the pairs. A name the loader's shell cannot export (not an identifier, or one of its
 * read-only variables such as `UID`) is left out.
 */
const ENVIRONMENT_LOADER = `for name in $(compgen -e); do export -n "$name"; done
while IFS= read -r -d '' name <&${ENVIRONMENT_FILE_DESCRIPTOR} && IFS= read -r -d '' value <&${ENVIRONMENT_FILE_DESCRIPTOR}; do
  case $name in
    ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*) ;;
    *) export "$name=$value" 2>/dev/null ;;
  esac
done
exec ${ENVIRONMENT_FILE_DESCRIPTOR}<&-
exec "$1" -c "$2"`

/**
 * The content of the file that gives a sandboxed shell exactly `environment` on `platform`: bubblewrap's words,
 * or on macOS the pairs the Seatbelt loader reads.
 */
function environmentFileContent(
  environment: Readonly<Record<string, string>>,
  platform: HostPlatform = hostPlatform(),
): string {
  if (platform === "macos") {
    return environmentPairs(environment)
  }
  return environmentArguments(environment)
}

export {
  CLEAR_ENVIRONMENT_WORD,
  ENVIRONMENT_FILE_DESCRIPTOR,
  ENVIRONMENT_LOADER,
  environmentArguments,
  environmentFileContent,
  environmentFileOption,
  environmentFileRedirection,
}
