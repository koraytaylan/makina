import { afterEach, expect, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { basename } from "node:path"
import process from "node:process"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { MAKINA_ROLE_RUNTIME_KEY, XDG_STATE_HOME_KEY } from "@makina/core/externalKeys.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { ROLE_RUNTIME_PROCESS } from "@makina/core/roleRuntimeSetting.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { claimEndpoint, endpointsFor, engineRoot } from "../src/engineEndpoint.ts"
import {
  engineStream,
  MAX_READY_CHARACTERS,
  RELAY_CHUNK_BYTES,
  relayTraffic,
  serverReady,
} from "../src/relay.ts"
import { PLUGIN_ROOT, READY_LINE } from "../src/server.ts"
import { closeListeners, echoingServe, listening } from "./claudeEngineListenerHarness.ts"
import { serverDirectories } from "./claudeEngineServerHarness.ts"
import { initializeRequest, PROJECT_DIR_VARIABLE } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("er-")
const streams: WebSocket[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const stream of streams.splice(0)) {
    stream.close()
  }
  for (const child of children.splice(0)) {
    child.kill("SIGKILL")
  }
  await closeListeners()
})

/** The Claude Code process the fixture servers serve where none is started. */
const CLAUDE_PID = 4242
const INITIALIZE_ID = 1
/** Bounded wait for a line, a close or a server's end. */
const WAIT = { attempts: 4000, intervalMs: 5 }
/** A bound on a start that a test of a silent server waits out. */
const SHORT_START_MS = 100
/** A bound on a start no test waits out. */
const LONG_START_MS = 20_000
/** A failure that is the report's first line and nothing after it. */
const FIRST_LINE_ALONE = /^the server said why$/u
/** The descriptor a started server reports on. */
const READY_FD = 3

/** The bytes of `text`. */
const bytesOf = (text: string) => new TextEncoder().encode(text)

/** An input that yields each chunk and then ends. */
async function* ending(chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield* chunks
}

/** An input that yields each chunk and then stays open for good. */
async function* staying(chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* chunks
  await new Promise<never>(() => undefined)
}

/** A live listener at an endpoint claimed under `root` for `claudePid`, and the relay's stream to it. */
async function relayedListener(root: string, lines: string[]) {
  const key = { claudePid: CLAUDE_PID, pluginRoot: PLUGIN_ROOT }
  const claimed = await claimEndpoint(root, key, process.pid)
  const echo = echoingServe()
  const served = await listening(claimed.endpoint.directory, { serve: echo.serve }, claimed.token)
  const stream = await engineStream({ root, key, onLine: (line) => lines.push(line) })
  streams.push(stream)
  return { key, echo, served, stream }
}

/** A child that runs `script` with a pipe on the ready descriptor, as a relay starts a server. */
function reporting(script: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  })
  children.push(child)
  return child
}

test("a relay finds the live server of its Claude Code process and starts none", async () => {
  const root = await scratch()
  const lines: string[] = []
  const { key, echo, served, stream } = await relayedListener(root, lines)
  stream.send(bytesOf("found\n").buffer as ArrayBuffer)
  expect(await pollUntil(() => lines.length > 0, WAIT)).toBe(true)
  expect({ lines, served: echo.lines, relays: served.relays }).toEqual({
    lines: ["FOUND"],
    served: ["found"],
    relays: [1],
  })
  expect(await endpointsFor(root, key)).toEqual([served.endpoint])
})

test("with no server that answers, a relay records why it passed one over and starts a server that outlives it, which the next relay finds", async () => {
  const stateHome = await scratch()
  const claude = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] })
  const environment = {
    [XDG_STATE_HOME_KEY]: stateHome,
    [PROJECT_DIR_VARIABLE]: await scratch(),
    [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS,
  }
  try {
    await withEnv(environment, async () => {
      const root = engineRoot()
      const key = { claudePid: claude.pid, pluginRoot: PLUGIN_ROOT }
      const dead = await claimEndpoint(root, key, process.ppid)
      const lines: string[] = []
      const first = await engineStream({ root, key, onLine: (line) => lines.push(line) })
      streams.push(first)
      first.send(bytesOf(`${initializeRequest(INITIALIZE_ID)}\n`).buffer as ArrayBuffer)
      expect(await pollUntil(() => lines.length > 0, WAIT)).toBe(true)
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({ id: INITIALIZE_ID, result: {} })
      const passedOver = `a relay passed over the engine server at ${dead.endpoint.directory}: refused: the engine server at ${dead.endpoint.socket} did not accept the connection`
      const recorded = async () =>
        ((await unlessMissing(readFile(diagnosticsPath(), "utf8"))) ?? "").includes(passedOver)
      expect(await pollUntil(recorded, WAIT)).toBe(true)
      const started = (await serverDirectories(root)).filter(
        (name) => name !== basename(dead.endpoint.directory),
      )
      expect(started).toHaveLength(1)
      first.close()
      const second = await engineStream({ root, key, onLine: () => undefined })
      streams.push(second)
      expect(await serverDirectories(root)).toHaveLength(started.length + 1)
      second.close()
      claude.kill("SIGKILL")
      await claude.exited
      const ended = async () => (await serverDirectories(root)).length === 1
      expect(await pollUntil(ended, WAIT)).toBe(true)
      expect(await serverDirectories(root)).toEqual([basename(dead.endpoint.directory)])
    })
  } finally {
    claude.kill("SIGKILL")
    await claude.exited
  }
})

test("a server that cannot start gives the relay its own sentence, and leaves no directory", async () => {
  const environment = { [XDG_STATE_HOME_KEY]: await scratch(), [PROJECT_DIR_VARIABLE]: undefined }
  await withEnv(environment, async () => {
    const root = engineRoot()
    const key = { claudePid: process.pid, pluginRoot: PLUGIN_ROOT }
    await expect(engineStream({ root, key, onLine: () => undefined })).rejects.toThrow(
      "the makina engine server could not start: CLAUDE_PROJECT_DIR is not set",
    )
    expect(await serverDirectories(root)).toEqual([])
  })
})

test("a started server is ready once its report's first line says so", async () => {
  const child = reporting(`require("node:fs").writeSync(${READY_FD}, "${READY_LINE}\\nmore\\n")`)
  await serverReady(child, LONG_START_MS)
  expect(child.killed).toBe(false)
})

test("a server that reports a failure fails the start with that sentence, and one that exits silently names the diagnostics log", async () => {
  const failing = reporting(
    `require("node:fs").writeSync(${READY_FD}, "the server said why\\nand more\\n")`,
  )
  await expect(serverReady(failing, LONG_START_MS)).rejects.toThrow(FIRST_LINE_ALONE)
  const silent = reporting("process.exit(0)")
  await expect(serverReady(silent, LONG_START_MS)).rejects.toThrow(
    `the makina engine server exited before it listened; see ${diagnosticsPath()}`,
  )
})

test("a failure report longer than the bound is cut there, never inside a character", async () => {
  const kept = "x".repeat(MAX_READY_CHARACTERS - 1)
  const child = reporting(
    `require("node:fs").writeSync(${READY_FD}, "${kept}" + String.fromCodePoint(0x1f600) + "\\n")`,
  )
  const failure = await serverReady(child, LONG_START_MS).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe(kept)
})

test("a server that reports nothing within the bound fails the start by that bound, and is ended", async () => {
  const child = reporting("setTimeout(() => undefined, 60000)")
  await expect(serverReady(child, SHORT_START_MS)).rejects.toThrow(
    `the makina engine server did not start within ${SHORT_START_MS} ms`,
  )
  expect(await pollUntil(() => child.exitCode !== null || child.signalCode !== null, WAIT)).toBe(
    true,
  )
})

test("a relay that reaches its input's end closes the stream and exits 0, with every byte sent first, a long piece in parts", async () => {
  const lines: string[] = []
  const { echo, stream } = await relayedListener(await scratch(), lines)
  const long = "x".repeat(RELAY_CHUNK_BYTES + RELAY_CHUNK_BYTES + 1)
  const input = ending([bytesOf(`first\n${long}`), bytesOf("\nlast\n")])
  expect(
    await within(relayTraffic(stream, input, new AbortController().signal), "the relay's end"),
  ).toBe(0)
  expect(await pollUntil(() => echo.ended.length > 0, WAIT)).toBe(true)
  expect(echo.lines).toEqual(["first", long, "last"])
})

test("a stop signal ends a relay whose input stays open, with exit 0", async () => {
  const { echo, stream } = await relayedListener(await scratch(), [])
  const stop = new AbortController()
  const relayed = relayTraffic(stream, staying([bytesOf("held\n")]), stop.signal)
  expect(await pollUntil(() => echo.lines.length > 0, WAIT)).toBe(true)
  stop.abort()
  expect(await within(relayed, "the relay's end")).toBe(0)
})

test("a stop signal that came before the stream opened ends the relay at once, with exit 0", async () => {
  const { stream } = await relayedListener(await scratch(), [])
  const relayed = relayTraffic(stream, staying([]), AbortSignal.abort())
  expect(await within(relayed, "the relay's end")).toBe(0)
})

test("a server that closes the stream ends its relay with exit 1, so Claude Code sees its MCP server end", async () => {
  const { echo, served, stream } = await relayedListener(await scratch(), [])
  const relayed = relayTraffic(stream, staying([bytesOf("held\n")]), new AbortController().signal)
  expect(await pollUntil(() => echo.lines.length > 0, WAIT)).toBe(true)
  await served.listener.close()
  expect(await within(relayed, "the relay's end")).toBe(1)
})

test("concurrent engineStream startups for the same key serialize under one guard and share one server", async () => {
  const stateHome = await scratch()
  const claude = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] })
  const environment = {
    [XDG_STATE_HOME_KEY]: stateHome,
    [PROJECT_DIR_VARIABLE]: await scratch(),
    [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS,
  }
  try {
    await withEnv(environment, async () => {
      const root = engineRoot()
      const key = { claudePid: claude.pid, pluginRoot: PLUGIN_ROOT }
      const linesA: string[] = []
      const linesB: string[] = []
      const [first, second] = await Promise.all([
        engineStream({ root, key, onLine: (line) => linesA.push(line) }),
        engineStream({ root, key, onLine: (line) => linesB.push(line) }),
      ])
      streams.push(first, second)
      expect(await serverDirectories(root)).toHaveLength(1)
      first.send(bytesOf(`${initializeRequest(INITIALIZE_ID)}\n`).buffer as ArrayBuffer)
      second.send(bytesOf(`${initializeRequest(INITIALIZE_ID + 1)}\n`).buffer as ArrayBuffer)
      expect(await pollUntil(() => linesA.length > 0 && linesB.length > 0, WAIT)).toBe(true)
    })
  } finally {
    claude.kill("SIGKILL")
    await claude.exited
  }
})
