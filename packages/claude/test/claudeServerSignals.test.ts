import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { MAKINA_ROLE_RUNTIME_KEY } from "@makina/core/externalKeys.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { Subprocess } from "bun"
import {
  BRIDGE_FACTS_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_TOKEN_DIRECTORY,
  bridgeTokenRelativePath,
} from "../src/bridgeProtocol.ts"
import { frameChunks } from "../src/mcpMessages.ts"
import { ROLE_RUNTIME_PROCESS } from "../src/roleRuntimeSetting.ts"
import { stopSignalHandler } from "../src/server.ts"
import {
  CREDENTIAL_ROOT_VARIABLE,
  initializeRequest,
  MCP_HARNESS_ENTRY,
  PROJECT_DIR_VARIABLE,
} from "./claudeMcpHarness.ts"

const SERVER_ENTRY = MCP_HARNESS_ENTRY
/** Bound on every reply and exit the probe waits for, so a hung server fails instead of stalling. */
const REPLY_TIMEOUT_MS = 10_000
const SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID"
const STATE_HOME_VARIABLE = "XDG_STATE_HOME"
const INITIALIZE_ID = 1
const POLL_ID = 2
const FACTS_ID = 3
const scratch = scratchDirectories("claude-signal-")

/** The server's stdout as its newline-framed lines, as the MCP client reads them. */
async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  for await (const line of frameChunks(stream)) {
    if (line.kind !== "line") {
      throw new Error("server emitted an oversize line")
    }
    yield line.text
  }
}

/** Reads replies until the one with `id` arrives, keeping every line read on the way. */
async function replyWithId(
  replies: AsyncGenerator<string>,
  id: number,
  seen: string[],
): Promise<void> {
  const step = await replies.next()
  if (step.done === true) {
    throw new Error(`server output ended before reply ${id}`)
  }
  seen.push(step.value)
  if (JSON.parse(step.value).id !== id) {
    await replyWithId(replies, id, seen)
  }
}

/** Writes one JSON-RPC message to the server's stdin. */
function sender(server: Subprocess<"pipe", "pipe", "pipe" | "ignore">): (message: unknown) => void {
  return (message) => {
    server.stdin.write(`${JSON.stringify(message)}\n`)
    server.stdin.flush()
  }
}

type ServerProcess = Subprocess<"pipe", "pipe", "pipe" | "ignore">

/** Spawns the test server entry for one session in fresh scratch roots, returning the credential root it writes to. */
async function spawnEntry(
  sessionId: string,
  stderr: "pipe" | "ignore",
  env: Readonly<Record<string, string>> = {},
): Promise<{ server: ServerProcess; credentialRoot: string }> {
  const project = await scratch()
  const stateHome = await scratch()
  const credentialRoot = await scratch()
  const server = Bun.spawn([process.execPath, SERVER_ENTRY], {
    env: {
      ...Bun.env,
      [PROJECT_DIR_VARIABLE]: project,
      [SESSION_VARIABLE]: sessionId,
      [STATE_HOME_VARIABLE]: stateHome,
      [CREDENTIAL_ROOT_VARIABLE]: credentialRoot,
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr,
  })
  return { server, credentialRoot }
}

test("a failed reply write unloads the served session and exits the server with a failure", async () => {
  const { server } = await spawnEntry("write-failure-session", "pipe")
  try {
    // Closing the read end makes the initialize reply's write fail, which owes one unload and a failure exit.
    await server.stdout.cancel()
    sender(server)(JSON.parse(initializeRequest(INITIALIZE_ID)))
    const stderr = new Response(server.stderr).text()
    expect(await within(server.exited, "server exit after a failed write", REPLY_TIMEOUT_MS)).toBe(
      1,
    )
    expect(await within(stderr, "server stderr", REPLY_TIMEOUT_MS)).toContain(
      "the Claude Code server could not send an answer",
    )
  } finally {
    server.kill("SIGKILL")
    await server.exited
  }
})

/** Initializes a spawned server, reads its credential, and sends one held poll. */
async function polled(server: ServerProcess, credentialRoot: string) {
  const replies = linesOf(server.stdout)
  const send = sender(server)
  send(JSON.parse(initializeRequest(INITIALIZE_ID)))
  await within(replies.next(), "initialize reply", REPLY_TIMEOUT_MS)
  // The credential is written before the server serves its first line, so it is current now.
  const [instance] = await readdir(join(credentialRoot, BRIDGE_TOKEN_DIRECTORY))
  const token = (
    await readFile(join(credentialRoot, bridgeTokenRelativePath(instance ?? "")), "utf8")
  ).trim()
  send({
    jsonrpc: "2.0",
    id: POLL_ID,
    method: "tools/call",
    params: {
      name: BRIDGE_POLL_TOOL,
      arguments: { waitMs: BRIDGE_POLL_WAIT_MS, loopId: "signal-loop", token },
    },
  })
  return { replies, send, token }
}

test("an engine of role agents asks the mod for its agents before it adopts a run, and a stop meanwhile exits 0", async () => {
  const { server, credentialRoot } = await spawnEntry("sweep-session", "ignore")
  try {
    const { replies } = await polled(server, credentialRoot)
    const answered: string[] = []
    await within(replyWithId(replies, POLL_ID, answered), "poll reply", REPLY_TIMEOUT_MS)
    const poll = JSON.parse(answered.at(-1) ?? "")
    const { items } = JSON.parse(poll.result.content[0].text)
    expect(items.map((item: { payload: unknown }) => item.payload)).toEqual([{ kind: "role.list" }])
    server.kill("SIGTERM")
    expect(await within(server.exited, "server exit", REPLY_TIMEOUT_MS)).toBe(0)
  } finally {
    server.kill("SIGKILL")
    await server.exited
  }
})

test("a value the role runtime setting cannot mean refuses the server's start", async () => {
  const { server } = await spawnEntry("setting-session", "pipe", {
    [MAKINA_ROLE_RUNTIME_KEY]: "agents-please",
  })
  try {
    const stderr = new Response(server.stderr as ReadableStream).text()
    expect(await within(server.exited, "server exit", REPLY_TIMEOUT_MS)).toBe(1)
    expect(await within(stderr, "server stderr", REPLY_TIMEOUT_MS)).toContain(
      `refused: ${MAKINA_ROLE_RUNTIME_KEY} must be unset or ${ROLE_RUNTIME_PROCESS}`,
    )
  } finally {
    server.kill("SIGKILL")
    await server.exited
  }
})

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`${signal} unloads a served session of role processes: a held host_poll is answered closed and the server exits 0`, async () => {
    const { server, credentialRoot } = await spawnEntry("signal-session", "ignore", {
      [MAKINA_ROLE_RUNTIME_KEY]: ROLE_RUNTIME_PROCESS,
    })
    try {
      const { replies, send, token } = await polled(server, credentialRoot)
      // Stdin is read in order, so the facts reply proves the poll line was read before the signal.
      send({
        jsonrpc: "2.0",
        id: FACTS_ID,
        method: "tools/call",
        params: { name: BRIDGE_FACTS_TOOL, arguments: { token } },
      })
      const answered: string[] = []
      await within(replyWithId(replies, FACTS_ID, answered), "facts reply", REPLY_TIMEOUT_MS)
      server.kill(signal)
      await within(drain(replies, answered), "replies after the signal", REPLY_TIMEOUT_MS)
      expect(await within(server.exited, "server exit", REPLY_TIMEOUT_MS)).toBe(0)
      const poll = answered.map((line) => JSON.parse(line)).find((reply) => reply.id === POLL_ID)
      expect(JSON.parse(poll.result.content[0].text)).toMatchObject({ ok: true, closed: true })
    } finally {
      server.kill("SIGKILL")
      await server.exited
    }
  })
}

/** Collects every remaining reply line until the server closes its output. */
async function drain(replies: AsyncGenerator<string>, into: string[]): Promise<void> {
  for await (const line of replies) {
    into.push(line)
  }
}

/** Drain bound the unit test passes, so the forced exit arrives within the test's own wait. */
const TEST_DRAIN_MS = 1

test("a stalled drain exits once a repeated stop signal's bounded drain elapses, never on the first signal", async () => {
  let unloads = 0
  let exits = 0
  // The first signal starts an unload that never settles, as a stalled run or session would.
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
  const forced = await pollUntil(() => exits > 0, { attempts: REPLY_TIMEOUT_MS, intervalMs: 1 })
  expect(forced).toBe(true)
  expect({ unloads, exits }).toEqual({ unloads: 1, exits: 1 })
})
