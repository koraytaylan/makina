import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { errorCode } from "@makina/core/errorMessage.ts"
import { canonicalPaths } from "@makina/core/fsCanonicalPath.ts"
import { PRIVATE_DIRECTORY_MODE } from "@makina/core/fsPath.ts"
import { GUARD_SUFFIX, pidIsLive, underGuard } from "@makina/core/lockGuard.ts"
import { type HostChoice, servesHost } from "./hosts.ts"
import type { SnapshotPaths } from "./snapshotStore.ts"

const INSTALL_GUARD_SUFFIX = `.makina-install${GUARD_SUFFIX}`

async function underInstallPathGuard<T>(path: string, update: () => Promise<T>): Promise<T> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  } catch (error) {
    throw new Error(`${path} cannot be written (${errorCode(error)}); makina changed nothing`, {
      cause: error,
    })
  }
  return underGuard(
    `${path}${INSTALL_GUARD_SUFFIX}`,
    {
      isLive: pidIsLive,
      refusal: (holder) =>
        new Error(
          `${path} is held by another makina install or uninstall (${holder}). Retry when it finishes.`,
        ),
    },
    update,
  )
}

/** Serialize a deploy through rollback and pruning, including commands with different overrides that share a destination. */
async function underInstallGuard<T>(
  paths: SnapshotPaths,
  host: HostChoice,
  update: () => Promise<T>,
): Promise<T> {
  const outputs = [paths.snapshotHome]
  if (servesHost(host, "opencode")) {
    outputs.push(paths.entryDir)
  }
  const claude = servesHost(host, "claude")
  if (claude) {
    outputs.push(paths.claudeSettings)
  }
  const canonical = await canonicalPaths(outputs)
  // The settings guard sits beside its directory, so an uninstall need not create a missing configuration directory.
  const resources = canonical.map((path, index) => {
    if (claude && index === canonical.length - 1) {
      return dirname(path)
    }
    return path
  })
  const distinct = [...new Set(resources)].sort(compareCodeUnits)
  const guarded = distinct.reduceRight<() => Promise<T>>(
    (next, path) => () => underInstallPathGuard(path, next),
    async () => {
      const current = await canonicalPaths(outputs)
      if (canonical.some((path, index) => path !== current[index])) {
        throw new Error("A makina install path changed during the update. Retry the command.")
      }
      return update()
    },
  )
  return guarded()
}

export { underInstallGuard }
