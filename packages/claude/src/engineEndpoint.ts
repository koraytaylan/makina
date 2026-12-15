/**
 * Where an engine server lives on disk: one private directory per server under the state home, which
 * holds its Unix socket and its bearer credential. The directory's name carries the Claude Code
 * process the server serves, the server's own process and a digest of the plugin code it runs, so a
 * relay finds the servers of its own Claude Code process and code without a lock, and a server
 * whose process is gone is recognised by its name. No role reaches the state home, so no role
 * reaches a socket or a credential.
 */

import { mkdir, readdir, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { pidIsLive } from "@makina/core/checkpointLock.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import { newCredential } from "./credential.ts"

/** Directory of the engine servers under the state home. */
const ENGINE_DIRECTORY = "engine"

/** File names inside one server's directory; short, since the socket's whole path is bounded. */
const SOCKET_NAME = "s"
const CREDENTIAL_NAME = "key"

/** Hex digits of the plugin root's digest in a directory name. */
const ROOT_DIGEST_CHARACTERS = 6

/**
 * Most bytes of a socket's path. A Unix socket address holds about a hundred, and Claude Code refuses
 * a longer path on the mod's requests, so a server never starts on a path its mod could not use.
 */
const MAX_SOCKET_PATH_BYTES = 100

/** Shape of a server's directory name: the Claude Code pid, the server's pid and the plugin root's digest. */
const ENDPOINT_NAME_PATTERN = /^(?<claude>[1-9][0-9]{0,9})-(?<server>[1-9][0-9]{0,9})-[0-9a-f]{6}$/u

/** One engine server's place on disk. */
interface EngineEndpoint {
  readonly directory: string
  readonly socket: string
  readonly credential: string
}

/** What a relay and a server agree on before either exists: whose Claude Code process and which plugin code. */
interface EngineKey {
  readonly claudePid: number
  readonly pluginRoot: string
}

/** The directory every engine server's own directory lies in. */
function engineRoot(): string {
  return join(makinaStateHome(), ENGINE_DIRECTORY)
}

/** The digest of a plugin root as a directory name carries it. */
function rootDigest(pluginRoot: string): string {
  return sha256Hex(pluginRoot).slice(0, ROOT_DIGEST_CHARACTERS)
}

/** The endpoint of the server directory `name` under `root`. */
function endpointIn(root: string, name: string): EngineEndpoint {
  const directory = join(root, name)
  return {
    directory,
    socket: join(directory, SOCKET_NAME),
    credential: join(directory, CREDENTIAL_NAME),
  }
}

/** The endpoint the server process `serverPid` of `key` uses under `root`. */
function endpointOf(root: string, key: EngineKey, serverPid: number): EngineEndpoint {
  return endpointIn(root, `${key.claudePid}-${serverPid}-${rootDigest(key.pluginRoot)}`)
}

/** The parts of every well-formed server directory name under `root`; a missing root holds none. */
async function endpointNames(
  root: string,
): Promise<{ readonly name: string; readonly claudePid: number; readonly serverPid: number }[]> {
  const names = (await unlessMissing(readdir(root))) ?? []
  return names.flatMap((name) => {
    const parts = ENDPOINT_NAME_PATTERN.exec(name)?.groups
    if (parts === undefined) {
      return []
    }
    return [{ name, claudePid: Number(parts.claude), serverPid: Number(parts.server) }]
  })
}

/**
 * The endpoints under `root` a relay of `key` may attach to: those named for its Claude Code process
 * and its plugin code, whatever server process made them. Whether one still answers is the caller's
 * to find out by connecting, which is the only proof.
 */
async function endpointsFor(root: string, key: EngineKey): Promise<EngineEndpoint[]> {
  const suffix = `-${rootDigest(key.pluginRoot)}`
  const names = await endpointNames(root)
  return names
    .filter((entry) => entry.claudePid === key.claudePid && entry.name.endsWith(suffix))
    .map((entry) => endpointIn(root, entry.name))
}

/**
 * Removes every server directory whose server is gone: its process has exited, or its process id is
 * this process's own, which a live server of an earlier start cannot hold. A name of any other shape
 * is left alone.
 */
async function pruneDeadEndpoints(root: string, ownPid: number): Promise<void> {
  const names = await endpointNames(root)
  const dead = names.filter((entry) => entry.serverPid === ownPid || !pidIsLive(entry.serverPid))
  await Promise.all(
    dead.map((entry) => rm(join(root, entry.name), { recursive: true, force: true })),
  )
}

/**
 * Prunes the directories of servers that are gone, then makes this server's own, private to the
 * user, and writes its new credential there.
 * @throws {Error} A refusal that names the path, when the socket's path is longer than
 * MAX_SOCKET_PATH_BYTES; nothing is created then.
 */
async function claimEndpoint(
  root: string,
  key: EngineKey,
  serverPid: number,
): Promise<{ readonly endpoint: EngineEndpoint; readonly token: string }> {
  const endpoint = endpointOf(root, key, serverPid)
  if (Buffer.byteLength(endpoint.socket) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      asRefusal(
        `the engine server's socket path ${endpoint.socket} is longer than ${MAX_SOCKET_PATH_BYTES} bytes; set XDG_STATE_HOME to a shorter directory`,
      ),
    )
  }
  await mkdir(root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await pruneDeadEndpoints(root, serverPid)
  await mkdir(endpoint.directory, { mode: PRIVATE_DIRECTORY_MODE })
  const token = newCredential()
  await writeFileAtomic(endpoint.credential, token, { mode: PRIVATE_FILE_MODE })
  return { endpoint, token }
}

/** Removes a server's own directory, with its socket and credential; one already gone is not an error. */
async function releaseEndpoint(endpoint: EngineEndpoint): Promise<void> {
  await rm(endpoint.directory, { recursive: true, force: true })
}

/** Server PID encoded in `endpoint`'s directory name, or undefined when malformed. */
function endpointServerPid(endpoint: EngineEndpoint): number | undefined {
  const server = ENDPOINT_NAME_PATTERN.exec(basename(endpoint.directory))?.groups?.server
  if (server === undefined) {
    return undefined
  }
  return Number(server)
}

export type { EngineEndpoint, EngineKey }
export {
  claimEndpoint,
  endpointOf,
  endpointServerPid,
  endpointsFor,
  engineRoot,
  MAX_SOCKET_PATH_BYTES,
  releaseEndpoint,
  rootDigest,
}
