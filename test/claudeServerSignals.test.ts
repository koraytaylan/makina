import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { BRIDGE_POLL_WAIT_MS, BRIDGE_TOKEN_RELATIVE_PATH } from "../src/claude/bridgeProtocol.ts"
import { MCP_PROTOCOL_VERSIONS } from "../src/claude/mcpProtocol.ts"
import { BRIDGE_CREDENTIAL_ROOT_VARIABLE } from "../src/claude/server.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const SERVER_ENTRY = resolve(import.meta.dir, "..", "src", "claude", "server.ts")
const scratch = scratchDirectories("claude-signal-")

/** Time the held host_poll is given to reach the server before the signal arrives. */
const HOLD_SETTLE_MS = 300
/** Bound on the first reply the probe waits for, so a hung server fails instead of stalling. */
const REPLY_TIMEOUT_MS = 10_000
const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR"
const SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID"
const STATE_HOME_VARIABLE = "XDG_STATE_HOME"
const INITIALIZE_ID = 1
const POLL_ID = 2

/** Splits a stream of bytes into its newline-terminated lines, as the MCP client reads them. */
async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffered = ""
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true })
    let newline = buffered.indexOf("\n")
    while (newline !== -1) {
      yield buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf("\n")
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`${signal} unloads a served session: a held host_poll is answered closed and the server exits 0`, async () => {
    const project = await scratch()
    const stateHome = await scratch()
    const credentialRoot = await scratch()
    const server = Bun.spawn([process.execPath, SERVER_ENTRY], {
      env: {
        ...Bun.env,
        [PROJECT_DIR_VARIABLE]: project,
        [SESSION_VARIABLE]: "signal-session",
        [STATE_HOME_VARIABLE]: stateHome,
        [BRIDGE_CREDENTIAL_ROOT_VARIABLE]: credentialRoot,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
    const replies = linesOf(server.stdout)
    const send = (message: unknown): void => {
      server.stdin.write(`${JSON.stringify(message)}\n`)
      server.stdin.flush()
    }
    send({
      jsonrpc: "2.0",
      id: INITIALIZE_ID,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: {} },
    })
    await within(replies.next(), "initialize reply", REPLY_TIMEOUT_MS)
    // The credential is written before the server serves its first line, so it is current now.
    const token = (await readFile(join(credentialRoot, BRIDGE_TOKEN_RELATIVE_PATH), "utf8")).trim()
    send({
      jsonrpc: "2.0",
      id: POLL_ID,
      method: "tools/call",
      params: {
        name: "host_poll",
        arguments: { waitMs: BRIDGE_POLL_WAIT_MS, loopId: "signal-loop", token },
      },
    })
    await Bun.sleep(HOLD_SETTLE_MS)
    server.kill(signal)
    const answered: string[] = []
    for await (const line of replies) {
      answered.push(line)
    }
    expect(await server.exited).toBe(0)
    const poll = answered.map((line) => JSON.parse(line)).find((reply) => reply.id === POLL_ID)
    expect(JSON.parse(poll.result.content[0].text)).toMatchObject({ ok: true, closed: true })
  })
}
