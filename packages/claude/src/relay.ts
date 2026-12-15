#!/usr/bin/env bun
/**
 * The MCP server command of the Claude Code plugin: a relay. Claude Code starts it for a session and
 * ends it with that session, so it holds nothing. It finds the engine server of its Claude Code
 * process, or starts one detached, and then carries Claude Code's MCP traffic between its own stdin
 * and stdout and one stream on the server's socket. The engine, and every run in it, lives in the
 * server: a relay that ends takes nothing with it, and the next one finds the same server.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { Readable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { pidIsLive } from "@makina/core/checkpointLock.ts"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { appendDiagnostic, diagnosticsPath } from "@makina/core/diagnostics.ts"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { codePointPrefix } from "@makina/core/excerpt.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE } from "@makina/core/fsPath.ts"
import { GUARD_SUFFIX, underGuard } from "@makina/core/lockGuard.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  ENGINE_MCP_PATH,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "./bridgeProtocol.ts"
import {
  type EngineEndpoint,
  type EngineKey,
  endpointOf,
  endpointServerPid,
  endpointsFor,
  engineRoot,
  rootDigest,
} from "./engineEndpoint.ts"
import { openEngineStream } from "./engineStream.ts"
import { PLUGIN_ROOT, READY_LINE } from "./server.ts"

/** What a relay calls the server in what it reports. */
const SERVER_LABEL = `the ${PRODUCT_NAME} engine server`

/** The server's entry, started with the Bun that runs this relay. */
const SERVER_ENTRY = join(import.meta.dir, "server.ts")

/** The descriptor a started server reports on: the first one past the three standard streams. */
const READY_FD = 3

/** Longest a started server may take to load its engine and listen. */
const SERVER_START_TIMEOUT_MS = 60_000
/** Maximum wait for a draining engine server whose stream refused to exit before starting a replacement. */
const SERVER_DRAIN_WAIT_MS = 10_000
/** Poll cadence while waiting for a draining engine server process to exit. */
const SERVER_DRAIN_POLL_MS = 100
/** HTTP status returned by a draining engine listener when rejecting new MCP streams. */
const SERVICE_UNAVAILABLE_STATUS = 503
/** Short probe timeout when distinguishing a draining server (503) from a dead socket. */
const DRAIN_PROBE_TIMEOUT_MS = 500

/** Most characters kept of a server's report; its ready line is five, and a failure is cut here. */
const MAX_READY_CHARACTERS = 4096

/** Most bytes of Claude Code's output one stream message carries; a longer piece is sent in parts. */
const RELAY_CHUNK_BYTES = 65_536

/** Signals that end a relay the way its input's end does. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/**
 * Opens the MCP stream of the server at `endpoint`, or answers undefined when no server answers
 * there: its credential is gone, cannot be read, or it does not accept the stream. Connecting is the
 * only proof that a server lives, so a failure here means a server to start and is no error of the
 * relay; why the endpoint was passed over goes to the diagnostics log.
 */
async function endpointIsDraining(endpoint: EngineEndpoint, token: string): Promise<boolean> {
  const pid = endpointServerPid(endpoint)
  if (pid === undefined || !pidIsLive(pid)) {
    return false
  }
  try {
    const response = await fetch(`http://localhost${ENGINE_MCP_PATH}`, {
      unix: endpoint.socket,
      headers: { [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} ${token}` },
      signal: AbortSignal.timeout(DRAIN_PROBE_TIMEOUT_MS),
    })
    return response.status === SERVICE_UNAVAILABLE_STATUS
  } catch {
    return false
  }
}

async function streamTo(
  endpoint: EngineEndpoint,
  onMessage: (text: string) => void,
): Promise<{ readonly stream?: WebSocket; readonly draining: boolean }> {
  let token: string | undefined
  try {
    token = await readBoundedStateFile(endpoint.credential, MAX_BRIDGE_TOKEN_LENGTH)
    if (token === undefined) {
      return { draining: false }
    }
    const stream = await openEngineStream({
      socket: endpoint.socket,
      path: ENGINE_MCP_PATH,
      token,
      onMessage,
    })
    return { stream, draining: false }
  } catch (error) {
    appendDiagnostic(
      `a relay passed over the engine server at ${endpoint.directory}: ${errorMessage(error)}`,
    )
    if (token !== undefined && (await endpointIsDraining(endpoint, token))) {
      return { draining: true }
    }
    return { draining: false }
  }
}

/** The stream of the first endpoint whose server answers, tried one after another, plus any draining endpoints. */
async function firstStream(
  endpoints: readonly EngineEndpoint[],
  onMessage: (text: string) => void,
  draining: EngineEndpoint[] = [],
): Promise<WebSocket | undefined> {
  const [endpoint, ...rest] = endpoints
  if (endpoint === undefined) {
    return undefined
  }
  const result = await streamTo(endpoint, onMessage)
  if (result.stream !== undefined) {
    return result.stream
  }
  if (result.draining) {
    draining.push(endpoint)
  }
  return firstStream(rest, onMessage, draining)
}

/**
 * Resolves once the server `child` reported that it listens.
 * @throws {Error} With the server's own sentence when it reports a failure, and otherwise one that
 * names how the start ended: the server exited, or reported nothing within `timeoutMs`.
 */
function serverReady(child: ChildProcess, timeoutMs: number): Promise<void> {
  const pipe = child.stdio[READY_FD] as Readable
  return new Promise<void>((resolve, reject) => {
    let report = ""
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      pipe.removeListener("data", onData)
      pipe.removeListener("end", settle)
      pipe.removeListener("error", settle)
      child.removeListener("error", settle)
      pipe.destroy()
    }
    const timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      child.kill()
      reject(new Error(`${SERVER_LABEL} did not start within ${timeoutMs} ms`))
    }, timeoutMs)
    const settle = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      const line = report.split("\n", 1)[0] ?? ""
      if (line === READY_LINE) {
        resolve()
      } else if (line === "") {
        reject(new Error(`${SERVER_LABEL} exited before it listened; see ${diagnosticsPath()}`))
      } else {
        reject(new Error(line))
      }
    }
    const onData = (text: string): void => {
      if (settled) {
        return
      }
      report = codePointPrefix(`${report}${text}`, MAX_READY_CHARACTERS)
      if (text.includes("\n")) {
        settle()
      }
    }
    pipe.setEncoding("utf8")
    pipe.on("data", onData)
    pipe.once("end", settle)
    pipe.once("error", settle)
    child.once("error", settle)
  })
}

/**
 * Starts a server for `key`, detached and in a session of its own, so no signal to this relay and no
 * end of it reaches the server, and resolves with its endpoint once it listens. The server takes
 * this relay's environment and working directory, which are its Claude Code session's.
 */
async function startServer(
  root: string,
  key: EngineKey,
  timeoutMs: number,
): Promise<EngineEndpoint> {
  const child = spawn(process.execPath, [SERVER_ENTRY, String(key.claudePid), String(READY_FD)], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  })
  child.unref()
  await serverReady(child, timeoutMs)
  if (child.pid === undefined) {
    throw new Error(`${SERVER_LABEL} was started without a process id`)
  }
  return endpointOf(root, key, child.pid)
}

/** Whose engine server a relay wants, where servers live, and who takes each line the server answers. */
interface RelayTarget {
  readonly root: string
  readonly key: EngineKey
  readonly onLine: (line: string) => void
}

async function waitForDrainingServers(
  endpoints: readonly EngineEndpoint[],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.min(SERVER_DRAIN_WAIT_MS, timeoutMs)
  await repeatSequentially(async () => {
    const draining = endpoints.some((endpoint) => {
      const pid = endpointServerPid(endpoint)
      return pid !== undefined && pidIsLive(pid)
    })
    if (!draining || Date.now() >= deadline) {
      return true
    }
    await delay(SERVER_DRAIN_POLL_MS)
    return REPEAT
  })
}

/**
 * The MCP stream of this Claude Code process's engine server: the live server's when one answers,
 * and otherwise that of a server started now. Each message is one MCP line for Claude Code.
 * @throws {Error} Naming the cause, when no server answers and one could not be started.
 */
async function engineStream(
  target: RelayTarget,
  timeoutMs: number = SERVER_START_TIMEOUT_MS,
): Promise<WebSocket> {
  const { root, key, onLine } = target
  const live = await firstStream(await endpointsFor(root, key), onLine)
  if (live !== undefined) {
    return live
  }
  await mkdir(root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const guard = join(root, `${key.claudePid}-${rootDigest(key.pluginRoot)}${GUARD_SUFFIX}`)
  return underGuard(
    guard,
    {
      isLive: pidIsLive,
      waitLimitMs: timeoutMs,
      refusal: (holder) => new Error(asRefusal(`${SERVER_LABEL} start is held by ${holder}`)),
    },
    async () => {
      const endpoints = await endpointsFor(root, key)
      const draining: EngineEndpoint[] = []
      const raced = await firstStream(endpoints, onLine, draining)
      if (raced !== undefined) {
        return raced
      }
      if (draining.length > 0) {
        await waitForDrainingServers(draining, timeoutMs)
      }
      const stream = await streamTo(await startServer(root, key, timeoutMs), onLine)
      if (stream.stream === undefined) {
        throw new Error(`${SERVER_LABEL} started and then refused its relay`)
      }
      return stream.stream
    },
  )
}

/** Sends one piece of Claude Code's output to the server, in parts of at most RELAY_CHUNK_BYTES. */
function sendChunk(stream: WebSocket, chunk: Uint8Array): void {
  for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) {
    stream.send(chunk.slice(offset, offset + RELAY_CHUNK_BYTES).buffer as ArrayBuffer)
  }
}

/**
 * Sends `input` to the server until the input ends, a stop signal arrives (or came while the stream
 * opened) or the server closes the stream. Only the last is a failure: Claude Code then sees its MCP server end, and starts a relay
 * again when it reconnects.
 * @returns The exit code: 0 when this relay ended the stream, 1 when the server did.
 */
function relayTraffic(
  stream: WebSocket,
  input: AsyncIterable<Uint8Array>,
  stop: AbortSignal,
): Promise<number> {
  return new Promise<number>((resolve) => {
    let ending = false
    const end = (): void => {
      ending = true
      stream.close()
    }
    stream.addEventListener(
      "close",
      () => {
        if (ending) {
          resolve(0)
        } else {
          resolve(1)
        }
      },
      { once: true },
    )
    if (stop.aborted) {
      end()
      return
    }
    stop.addEventListener("abort", end, { once: true })
    const forward = async (): Promise<void> => {
      for await (const chunk of input) {
        sendChunk(stream, chunk)
      }
    }
    forward().then(end, end)
  })
}

/** Runs the relay of this process over its standard streams and exits with its code. */
async function runRelay(): Promise<void> {
  const stop = new AbortController()
  for (const name of STOP_SIGNALS) {
    process.on(name, () => stop.abort())
  }
  // A closed reader raises 'error' on stdout; the relay then ends with its input, so the error is dropped here.
  process.stdout.on("error", () => stop.abort())
  try {
    const stream = await engineStream({
      root: engineRoot(),
      key: { claudePid: process.ppid, pluginRoot: PLUGIN_ROOT },
      onLine: (line) => process.stdout.write(`${line}\n`),
    })
    const code = await relayTraffic(stream, process.stdin, stop.signal)
    if (code !== 0) {
      process.stderr.write(`${SERVER_LABEL} closed the connection\n`)
    }
    process.exit(code)
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    process.exit(1)
  }
}

if (import.meta.main) {
  runRelay()
}

export type { RelayTarget }
export { engineStream, MAX_READY_CHARACTERS, RELAY_CHUNK_BYTES, relayTraffic, serverReady }
