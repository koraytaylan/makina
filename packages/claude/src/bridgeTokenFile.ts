/**
 * The bridge credential files under the plugin root. Every engine writes its own file, named by its instance (its
 * process id and a random suffix), so concurrent sessions of one plugin never overwrite each other's credential; the
 * mod learns which file is its engine's from host_hello. A file whose process has exited is pruned at the next start,
 * and an engine removes its own file when it unloads.
 */

import { randomBytes } from "node:crypto"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { pidIsLive } from "@makina/core/checkpointLock.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import {
  BRIDGE_INSTANCE_PATTERN,
  BRIDGE_TOKEN_DIRECTORY,
  bridgeTokenRelativePath,
} from "./bridgeProtocol.ts"
import { newCredential } from "./credential.ts"

/** Random bytes in an instance suffix: 32 hex digits, as BRIDGE_INSTANCE_PATTERN requires. */
const INSTANCE_SUFFIX_BYTES = 16

/** One engine's credential: its token, the instance that names its file, and the file's path. */
interface BridgeCredential {
  readonly token: string
  readonly instance: string
  readonly path: string
}

/**
 * Removes every credential file whose engine is gone: its process has exited, or its process id is this process's
 * own, which a live engine of an earlier instance cannot hold. A name of any other shape is left alone.
 */
async function pruneStaleCredentials(directory: string, ownPid: number): Promise<void> {
  const names = (await unlessMissing(readdir(directory))) ?? []
  const stale = names.filter((name) => {
    if (!BRIDGE_INSTANCE_PATTERN.test(name)) {
      return false
    }
    const pid = Number(name.slice(0, name.indexOf("-")))
    return pid === ownPid || !pidIsLive(pid)
  })
  await Promise.all(stale.map((name) => rm(join(directory, name), { force: true })))
}

/** Prunes stale credentials, then generates and persists this process's own under `credentialRoot`. */
async function issueBridgeCredential(
  credentialRoot: string,
  pid: number,
): Promise<BridgeCredential> {
  const directory = join(credentialRoot, BRIDGE_TOKEN_DIRECTORY)
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await pruneStaleCredentials(directory, pid)
  const instance = `${pid}-${randomBytes(INSTANCE_SUFFIX_BYTES).toString("hex")}`
  const token = newCredential()
  const path = join(credentialRoot, bridgeTokenRelativePath(instance))
  await writeFileAtomic(path, token, { mode: PRIVATE_FILE_MODE })
  return { token, instance, path }
}

/** Removes this engine's own credential file; a file already gone is not an error. */
async function removeBridgeCredential(credential: BridgeCredential): Promise<void> {
  await rm(credential.path, { force: true })
}

export type { BridgeCredential }
export { issueBridgeCredential, pruneStaleCredentials, removeBridgeCredential }
