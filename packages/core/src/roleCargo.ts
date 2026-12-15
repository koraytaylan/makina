/** The `cargo` of a role that can leave its checkout: each checkout it builds in gets its own target directory. */

import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { buildDirectory, shellQuote } from "./execution.ts"
import { CARGO_BUILD_TARGET_DIR_KEY, CARGO_TARGET_DIR_KEY, PATH_KEY } from "./externalKeys.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { writeFileAtomic } from "./fsPath.ts"
import { hostEnvironment } from "./hostEnvironment.ts"

/** The directory under a build directory holding the shim; never scratch, which a role may delete. */
const SHIM_DIRECTORY = "cargo-shim"

/** The directory under a build directory holding the targets of the checkouts a role visits. */
const VISITED_CHECKOUTS_DIRECTORY = "checkouts"

/** A script its owner can run. */
const SHIM_FILE_MODE = 0o700

/**
 * The script standing in for `cargo`. One target directory across checkouts is not a cache: Cargo names a unit by
 * its path inside the workspace and judges it fresh by file times, so a checkout reuses the binaries another one
 * built, and those read that other checkout's files through the `CARGO_MANIFEST_DIR` compiled into them. Only the
 * role's own checkout keeps the target its gates share; the shim leaves `PATH`, so a nested `cargo` is the real one.
 */
function cargoShim(checkout: string, directory: string): string {
  return `#!/bin/sh
shim=${shellQuote(join(directory, SHIM_DIRECTORY))}
rest=$PATH
trimmed=
first=1
while [ -n "$rest" ]; do
  case $rest in
    *:*) entry=\${rest%%:*}; rest=\${rest#*:} ;;
    *) entry=$rest; rest= ;;
  esac
  if [ "$entry" != "$shim" ]; then
    if [ "$first" -eq 1 ]; then
      trimmed=$entry
      first=0
    else
      trimmed=$trimmed:$entry
    fi
  fi
done
PATH=$trimmed
export PATH
from=.
previous=
for word in "$@"; do
  case $word in --) break ;; --manifest-path=*) from=$(dirname -- "\${word#--manifest-path=}") ;; esac
  case $previous in --manifest-path) from=$(dirname -- "$word") ;; esac
  previous=$word
done
top=$(git -C "$from" rev-parse --show-toplevel 2>/dev/null) || exec cargo "$@"
if [ "$top" != ${shellQuote(checkout)} ]; then
  key=$(printf %s "$top" | { sha256sum 2>/dev/null || shasum -a 256; }) || exit 1
  ${CARGO_TARGET_DIR_KEY}=${shellQuote(join(directory, VISITED_CHECKOUTS_DIRECTORY))}/\${key%% *}/target
  ${CARGO_BUILD_TARGET_DIR_KEY}=$${CARGO_TARGET_DIR_KEY}
  export ${CARGO_TARGET_DIR_KEY} ${CARGO_BUILD_TARGET_DIR_KEY}
fi
exec cargo "$@"
`
}

/**
 * Install the shim for a role whose home checkout is `checkout`.
 * @returns The `PATH` that finds it first, over `path` or else the host's.
 */
async function cargoShimPath(checkout: string, path: string | undefined): Promise<string> {
  const directory = buildDirectory(checkout)
  const shim = join(directory, SHIM_DIRECTORY)
  await mkdir(shim, { recursive: true })
  await writeFileAtomic(join(shim, "cargo"), cargoShim(await canonicalPath(checkout), directory), {
    mode: SHIM_FILE_MODE,
  })
  return `${shim}:${path ?? hostEnvironment()[PATH_KEY] ?? ""}`
}

export { cargoShimPath }
