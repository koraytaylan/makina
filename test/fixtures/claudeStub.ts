/**
 * Stub for the `claude` executable of a role process. It speaks the stream-json protocol the
 * engine relies on (initialize reply, one init per turn, result, interrupt, compaction) and reads
 * its scenario from environment variables, so role-process tests never reach a live model.
 * Run it through the launcher {@link writeClaudeLauncher} creates; importing this module does not
 * start the stub.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import type { RoleFlags, RoleSpec } from "../../src/claude/roleContract.ts"
import { ROLE_PERMISSION_MODE } from "../../src/claude/roleProcess.ts"
import { wireLine } from "../../src/claude/roleStream.ts"

/** Scenario switches read from the environment. STUB_MODE: normal, silent-init, no-init, garbage, oversize, exit-on-turn, unsolicited-result, result-session, hang-turn, ignore-close, interrupt-error, compact, double-result, ignore-close, ignore-term (ignores SIGTERM and stdin close), event-flood. */
export const STUB_MODE = "STUB_MODE"
/** How long the late-interrupt-ack scenario delays its interrupt acknowledgement, in milliseconds. */
export const LATE_INTERRUPT_ACK_MS = 400
const AUTHORIZATION_HEADER = "Authorization"
export const STUB_RECORD = "STUB_RECORD"
export const STUB_INIT = "STUB_INIT"
export const STUB_INITIALIZE = "STUB_INITIALIZE"
export const STUB_TOOLS = "STUB_TOOLS"
export const STUB_MCP_STATUS = "STUB_MCP_STATUS"
export const STUB_TEXT = "STUB_TEXT"

/** Per-turn usage the stub reports: 9 output tokens of which 4 are thinking. */
const ZERO_USAGE = {
  inputTokens: 2,
  outputTokens: 9,
  cacheReadInputTokens: 11,
  cacheCreationInputTokens: 14,
  outputTokensDetails: { thinkingTokens: 4 },
}

/** Delay before the stub answers a turn, so an interrupt can land while it is in flight. */
const SLEEP_MS = 5
/** Bytes written without a newline, past the role's stream-line bound. */
const OVERSIZE_RECORD_BYTES = 5_000_000
/** Exit status of a process that dies on its first turn. */
const EXIT_ON_TURN_CODE = 3
/** Executable mode for the launcher the stub is started through. */
const EXECUTABLE_MODE = 0o755
/** Keeps a stub that ignores stdin close alive until it is terminated. */
const IGNORE_CLOSE_TICK_MS = 1000
/** A session id no stub run serves, reported by the "result-session" mode. */
const OTHER_SESSION_ID = "00000000-0000-4000-8000-000000000000"

type Json = Record<string, unknown>

function parseOverride(name: string): Json {
  const text = Bun.env[name]
  if (text === undefined || text === "") {
    return {}
  }
  return JSON.parse(text) as Json
}

/** The tools the stub reports: its scenario's list, or read and write. */
function stubTools(): unknown {
  const listed = Bun.env[STUB_TOOLS]
  if (listed === undefined) {
    return ["Read", "Write"]
  }
  return JSON.parse(listed)
}

/** The session a result reports: the other session in "result-session" mode, the stub's own otherwise. */
function sessionOfResult(state: StubState): string {
  if (state.mode === "result-session") {
    return OTHER_SESSION_ID
  }
  return state.sessionId
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  return argv[index + 1]
}

function emit(record: Json): void {
  process.stdout.write(`${wireLine(record)}\n`)
}

function mcpServerNames(path: string | undefined): string[] {
  if (path === undefined) {
    return []
  }
  const config = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Json }
  return Object.keys(config.mcpServers ?? {})
}

function initRecord(argv: readonly string[], sessionId: string): Json {
  const servers = mcpServerNames(argValue(argv, "--mcp-config"))
  const status = Bun.env[STUB_MCP_STATUS] ?? "connected"
  const tools = stubTools()
  return {
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    sessionId,
    tools,
    mcpServers: servers.map((name) => ({ name, status })),
    model: "claude-haiku-5-5",
    permissionMode: ROLE_PERMISSION_MODE,
    ...parseOverride(STUB_INIT),
  }
}

function resultRecord(sessionId: string, text: string, subtype: string, usage: Json): Json {
  return {
    type: "result",
    subtype,
    isError: subtype !== "success",
    result: text,
    sessionId,
    usage,
  }
}

/** The stub's state: the session it serves and the turn in flight, if any. */
interface StubState {
  readonly argv: readonly string[]
  readonly mode: string
  readonly sessionId: string
  turnTimer: ReturnType<typeof setTimeout> | undefined
  turnOpen: boolean
}

function handleControl(state: StubState, record: Json): void {
  const request = record.request as Json
  const requestId = record.request_id as string
  if (request.subtype === "initialize") {
    if (state.mode === "silent-init") {
      return
    }
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        requestId,
        response: {
          pid: process.pid,
          currentPermissionMode: ROLE_PERMISSION_MODE,
          ...parseOverride(STUB_INITIALIZE),
        },
      },
    })
    return
  }
  if (request.subtype === "interrupt") {
    if (state.mode === "silent-interrupt") {
      return
    }
    if (state.mode === "late-interrupt-ack") {
      // The turn stops now, but the acknowledgement arrives only after the host's waiter has given up.
      setTimeout(() => {
        emit({
          type: "control_response",
          response: { subtype: "success", requestId, response: {} },
        })
      }, LATE_INTERRUPT_ACK_MS)
      interruptTurn(state)
      return
    }
    if (state.mode === "interrupt-error") {
      emit({
        type: "control_response",
        response: { subtype: "error", requestId, error: "nothing to interrupt" },
      })
      return
    }
    emit({
      type: "control_response",
      response: { subtype: "success", requestId, response: {} },
    })
    interruptTurn(state)
  }
}

/** Usage an interrupted turn's result reports: none, as Claude Code's does for a stopped turn. */
const INTERRUPTED_RESULT_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  outputTokensDetails: { thinkingTokens: 0 },
}

/** Ends an open turn as interrupted: its partial assistant message carries the billed usage. */
function interruptTurn(state: StubState): void {
  if (!state.turnOpen) {
    return
  }
  emit({
    type: "assistant",
    message: {
      id: "msg_stub_partial",
      model: "claude-haiku-5-5",
      stopReason: null,
      content: [{ type: "text", text: "" }],
      usage: ZERO_USAGE,
    },
    sessionId: state.sessionId,
  })
  finishTurn(
    state,
    "error_during_execution",
    "Request interrupted by user",
    INTERRUPTED_RESULT_USAGE,
  )
}

function finishTurn(
  state: StubState,
  subtype: string,
  text: string,
  usage: Json = ZERO_USAGE,
): void {
  if (state.turnTimer !== undefined) {
    clearTimeout(state.turnTimer)
  }
  state.turnTimer = undefined
  state.turnOpen = false
  const sessionId = sessionOfResult(state)
  emit(resultRecord(sessionId, text, subtype, usage))
  if (state.mode === "double-result") {
    emit(resultRecord(state.sessionId, text, subtype, usage))
  }
}

/** Assistant records an "event-flood" turn writes: more than a role process may record. */
const FLOOD_RECORDS = 100_001

function startTurn(state: StubState): void {
  const { mode, sessionId } = state
  if (mode === "garbage") {
    process.stdout.write("this is not json\n")
    return
  }
  if (mode === "event-flood") {
    for (let index = 0; index < FLOOD_RECORDS; index += 1) {
      emit({
        type: "assistant",
        message: {
          id: `msg_flood_${index}`,
          model: "claude-haiku-5-5",
          stopReason: null,
          content: [],
        },
        sessionId,
      })
    }
  }
  if (mode === "oversize") {
    process.stdout.write("x".repeat(OVERSIZE_RECORD_BYTES))
    return
  }
  if (mode === "exit-on-turn") {
    process.exit(EXIT_ON_TURN_CODE)
  }
  if (mode === "unsolicited-result") {
    emit(resultRecord(sessionId, "unasked", "success", ZERO_USAGE))
    return
  }
  if (mode !== "no-init") {
    emit(initRecord(state.argv, sessionId))
  }
  if (mode === "compact") {
    emit({
      type: "system",
      subtype: "compact_boundary",
      sessionId,
      uuid: "11111111-2222-4333-8444-555555555555",
      compactMetadata: { trigger: "manual", preTokens: 25_563, postTokens: 5889 },
    })
  }
  state.turnOpen = true
  if (mode === "hang-turn" || mode === "interrupt-error") {
    return
  }
  const text = Bun.env[STUB_TEXT] ?? "STUB-OK"
  state.turnTimer = setTimeout(() => {
    emit({
      type: "assistant",
      message: {
        id: "msg_stub_1",
        model: "claude-haiku-5-5",
        stopReason: null,
        content: [
          { type: "text", text: `${text}` },
          { type: "tool_use", id: "t1", name: "Read", input: {} },
        ],
      },
      sessionId,
    })
    finishTurn(state, "success", text)
  }, SLEEP_MS)
}

function handleLine(state: StubState, line: string): void {
  if (line.trim() === "") {
    return
  }
  const record = JSON.parse(line) as Json
  if (record.type === "control_request") {
    handleControl(state, record)
    return
  }
  if (record.type === "user") {
    startTurn(state)
  }
}

/** Runs the stub until stdin closes; the stub ignores stdin close in "ignore-close" mode. */
export function runClaudeStub(argv: readonly string[]): void {
  const sessionId = argValue(argv, "--resume") ?? argValue(argv, "--session-id") ?? ""
  if (Bun.env[STUB_RECORD] !== undefined) {
    const record = { argv, cwd: process.cwd(), pid: process.pid, env: Bun.env }
    writeFileSync(Bun.env[STUB_RECORD] as string, JSON.stringify(record))
  }
  const state: StubState = {
    argv,
    mode: Bun.env[STUB_MODE] ?? "normal",
    sessionId,
    turnTimer: undefined,
    turnOpen: false,
  }
  let buffered = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => {
    buffered += chunk
    let newline = buffered.indexOf("\n")
    while (newline !== -1) {
      handleLine(state, buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf("\n")
    }
  })
  if (state.mode === "ignore-term") {
    process.on("SIGTERM", () => undefined)
  }
  process.stdin.on("end", () => {
    if (state.mode === "ignore-close" || state.mode === "ignore-term") {
      setInterval(() => undefined, IGNORE_CLOSE_TICK_MS)
      return
    }
    process.exit(0)
  })
}

if (import.meta.main) {
  runClaudeStub(process.argv.slice(2))
}

/** Writes an executable launcher that runs this stub with the current Bun, and returns its path. */
export async function writeClaudeLauncher(directory: string): Promise<string> {
  const launcher = join(directory, "claude")
  const stub = fileURLToPath(import.meta.url)
  await writeFile(launcher, `#!/bin/sh\nexec '${process.execPath}' '${stub}' "$@"\n`)
  await chmod(launcher, EXECUTABLE_MODE)
  return launcher
}

/** A spec whose state directory and checkout live under `root`; the stub reports `root` as the cwd. */
export function stubSpec(
  root: string,
  sessionId: string,
  overrides: Partial<RoleSpec> = {},
): RoleSpec {
  return {
    sessionId,
    title: "stub role",
    cwd: root,
    pin: { model: "haiku", effort: "low" },
    rules: [],
    env: {},
    stateDir: join(root, "state"),
    confinement: undefined,
    bridge: { url: "http://127.0.0.1:0/mcp", token: "stub-token" },
    maskPaths: [],
    ...overrides,
  }
}

/** Flags for the stub: a makina MCP server configured, and Bash, WebFetch and WebSearch settled as the role rules say. */
export function stubFlags(): RoleFlags {
  return {
    allowedTools: ["Read", "Write"],
    disallowedTools: ["WebFetch", "WebSearch"],
    settings: { crossSessionInbound: "refuse" },
    rulesFile: { tools: ["Read", "Write"] },
    mcpConfig: {
      mcpServers: {
        makina: {
          type: "http",
          url: "http://127.0.0.1:0/mcp",
          headers: { [AUTHORIZATION_HEADER]: "Bearer stub" },
        },
      },
    },
  }
}
