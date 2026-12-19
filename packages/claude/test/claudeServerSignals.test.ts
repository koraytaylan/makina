import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { MAKINA_ROLE_RUNTIME_KEY } from "@makina/core/externalKeys.ts"
import { ROLE_RUNTIME_PROCESS } from "@makina/core/roleRuntimeSetting.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import {
  ATTACH_SUPERSEDED_CODE,
  ENGINE_ATTACH_PATH,
  ENGINE_MCP_PATH,
  type HostRequest,
} from "../src/bridgeProtocol.ts"
import { openEngineStream } from "../src/engineStream.ts"
import { READY_LINE, stopSignalHandler } from "../src/server.ts"
import {
  killServers,
  SERVER_BOUND_MS,
  type StartedServer,
  serverDirectories,
  startEngineServer,
} from "./claudeEngineServerHarness.ts"
import { initializeRequest } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("es-")
const streams: WebSocket[] = []

afterEach(() => {
  for (const stream of streams.splice(0)) {
    stream.close()
  }
  killServers()
})

const INITIALIZE_ID = 1
/** Bounded wait for a message or a close to arrive from a live server. */
const WAIT = { attempts: 2000, intervalMs: 5 }

/** A stream of a started server, with its messages and close codes recorded. */
async function streamOf(server: StartedServer, path: string) {
  const messages: string[] = []
  const closes: number[] = []
  const token = (await readFile(server.endpoint.credential, "utf8")).trim()
  const stream = await openEngineStream({
    socket: server.endpoint.socket,
    path,
    token,
    onMessage: (text) => {
      messages.push(text)
    },
  })
  stream.addEventListener("close", (event) => {
    closes.push(event.code)
  })
  streams.push(stream)
  return { stream, messages, closes }
}

/** A server of role processes in fresh scratch directories, which pushes nothing at its start. */
async function processRoleServer(): Promise<StartedServer> {
  return startEngineServer({
    stateHome: await scratch(),
    project: await scratch(),
    env: { [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS },
  })
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`${signal} stops a serving server in order: its streams end, it exits 0 and its directory is gone`, async () => {
    const server = await processRoleServer()
    expect(server.report).toBe(READY_LINE)
    const relay = await streamOf(server, ENGINE_MCP_PATH)
    const attached = await streamOf(server, ENGINE_ATTACH_PATH)
    relay.stream.send(
      new TextEncoder().encode(`${initializeRequest(INITIALIZE_ID)}\n`).buffer as ArrayBuffer,
    )
    expect(await pollUntil(() => relay.messages.length > 0, WAIT)).toBe(true)
    expect(JSON.parse(relay.messages[0] ?? "")).toMatchObject({ id: INITIALIZE_ID, result: {} })
    server.child.kill(signal)
    expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(0)
    expect(await pollUntil(() => attached.closes.length > 0 && relay.closes.length > 0, WAIT)).toBe(
      true,
    )
    // The engine unloads cleanly and closes the listener without issuing a superseding exit code:
    // the attach process then exits as closed by the server.
    expect({ attached: attached.closes.length, relay: relay.closes.length }).toEqual({
      attached: 1,
      relay: 1,
    })
    expect(attached.closes).not.toContain(ATTACH_SUPERSEDED_CODE)
    expect(await serverDirectories(server.root)).toEqual([])
  })
}

test("an engine of role agents asks the mod for its agents before it adopts a run, and a stop meanwhile exits 0", async () => {
  const server = await startEngineServer({ stateHome: await scratch(), project: await scratch() })
  expect(server.report).toBe(READY_LINE)
  const attached = await streamOf(server, ENGINE_ATTACH_PATH)
  expect(await pollUntil(() => attached.messages.length > 0, WAIT)).toBe(true)
  const pushed = attached.messages.map((message) => (JSON.parse(message) as HostRequest).payload)
  expect(pushed).toEqual([{ kind: "role.list" }])
  server.child.kill("SIGTERM")
  expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(0)
})

test("a value the role runtime setting cannot mean refuses the server's start in its own words, and leaves no directory", async () => {
  const stateHome = await scratch()
  const server = await startEngineServer({
    stateHome,
    project: await scratch(),
    env: { [MAKINA_ROLE_RUNTIME_KEY]: "agents-please" },
  })
  const refusal = `the makina engine server could not start: ${MAKINA_ROLE_RUNTIME_KEY} must be unset or ${ROLE_RUNTIME_PROCESS}`
  expect(server.report).toStartWith(refusal)
  expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(1)
  expect(await serverDirectories(server.root)).toEqual([])
  expect(await readFile(join(stateHome, "makina", "diagnostics.log"), "utf8")).toContain(refusal)
})

test("a server whose Claude Code process is gone ends on its own, exits 0 and removes its directory", async () => {
  const claude = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] })
  const stateHome = await scratch()
  try {
    const server = await startEngineServer({
      stateHome,
      project: await scratch(),
      claudePid: claude.pid,
      env: { [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS },
    })
    expect(server.report).toBe(READY_LINE)
    expect(await serverDirectories(server.root)).toHaveLength(1)
    claude.kill("SIGKILL")
    await claude.exited
    expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(0)
    expect(await serverDirectories(server.root)).toEqual([])
    expect(await readFile(join(stateHome, "makina", "diagnostics.log"), "utf8")).toContain(
      `the makina engine server ${server.child.pid} ended: its Claude Code process ended`,
    )
  } finally {
    claude.kill("SIGKILL")
    await claude.exited
  }
})

/** Drain bound the unit test passes, so the forced exit arrives within the test's own wait. */
const TEST_DRAIN_MS = 1

test("a stalled drain exits once a repeated stop signal's bounded drain elapses, never on the first signal", async () => {
  let unloads = 0
  let exits = 0
  // The first signal starts a stop that never settles, as a stalled run or session would.
  const onStop = stopSignalHandler(
    () => {
      unloads += 1
    },
    () => {
      exits += 1
    },
    TEST_DRAIN_MS,
  )
  onStop()
  expect({ unloads, exits }).toEqual({ unloads: 1, exits: 0 })
  onStop()
  onStop()
  const forced = await pollUntil(() => exits > 0, { attempts: SERVER_BOUND_MS, intervalMs: 1 })
  expect(forced).toBe(true)
  expect({ unloads, exits }).toEqual({ unloads: 1, exits: 1 })
})
