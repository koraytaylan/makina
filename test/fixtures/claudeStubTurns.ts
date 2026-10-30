/**
 * Part of the Claude role-process stub: see claudeStub.ts.
 */

import { writeFileSync } from "node:fs"
import process from "node:process"
import {
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_STREAM_LINE_BYTES,
  ROLE_PERMISSION_MODE,
} from "../../src/claude/roleSession.ts"
import {
  LATE_INTERRUPT_ACK_MS,
  STUB_INITIALIZE,
  STUB_MODE,
  STUB_RECORD,
  STUB_TEXT,
} from "./claudeStubNames.ts"
import {
  argValue,
  EXIT_ON_TURN_CODE,
  emit,
  FLOOD_RECORDS,
  IGNORE_CLOSE_TICK_MS,
  INTERRUPTED_RESULT_USAGE,
  initRecord,
  type Json,
  OVERSIZE_RECORD_BYTES,
  parseOverride,
  resultRecord,
  SLEEP_MS,
  sessionOfResult,
  ZERO_USAGE,
} from "./claudeStubRecords.ts"

function handleControl(state: StubState, record: Json): void {
  const request = record.request as Json
  const requestId = record.request_id as string
  if (request.subtype === "initialize") {
    if (state.mode === "silent-init") {
      return
    }
    if (state.mode === "exit-on-resume" && state.argv.includes("--resume")) {
      exitWithSplitStderr()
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

/** Turns the "turn-flood" stub has settled; the process is started per role, so the count is per process. */
let floodTurns = 0

/** Writes `count` assistant records that carry no content, each a non-terminal event of the role record. */
function emitFloodRecords(sessionId: string, count: number): void {
  for (let index = 0; index < count; index += 1) {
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

function startTurn(state: StubState): void {
  const { mode, sessionId } = state
  if (mode === "garbage") {
    process.stdout.write("this is not json\n")
    return
  }
  if (mode === "event-flood") {
    emitFloodRecords(sessionId, FLOOD_RECORDS)
  }
  if (mode === "oversize") {
    process.stdout.write("x".repeat(OVERSIZE_RECORD_BYTES))
    return
  }
  if (mode === "oversize-line") {
    process.stdout.write(`${"x".repeat(MAX_ROLE_STREAM_LINE_BYTES + 1)}\n`)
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
  if (mode === "turn-flood") {
    // The first turn fills the record to its bound; every later turn settles with no assistant record.
    if (floodTurns === 0) {
      emitFloodRecords(sessionId, MAX_ROLE_PROCESS_EVENTS)
    }
    floodTurns += 1
    finishTurn(state, "success", "flood-ok")
    return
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

function handleStubLine(state: StubState, line: string): void {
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

/** Named delay between the two halves of the split stderr message, in milliseconds. */
const STDERR_SPLIT_MS = 50

/** A two-byte UTF-8 character, written across two stderr writes. */
const SPLIT_CHARACTER = "\u00e9"

const NEWLINE_BYTE = 0x0a

const EXIT_FAILURE = 1

/**
 * Writes a stderr message whose two-byte character is split across two writes, then exits 1. A
 * decoder that works per chunk turns the character into replacement characters.
 */
function exitWithSplitStderr(): void {
  const [first, second] = Buffer.from(SPLIT_CHARACTER)
  process.stderr.write(Buffer.concat([Buffer.from("resume failed: "), Buffer.from([first ?? 0])]))
  setTimeout(() => {
    process.stderr.write(Buffer.from([second ?? 0, NEWLINE_BYTE]), () => process.exit(EXIT_FAILURE))
  }, STDERR_SPLIT_MS)
}

/** The stub's state: the session it serves and the turn in flight, if any. */
export interface StubState {
  readonly argv: readonly string[]
  readonly mode: string
  readonly sessionId: string
  turnTimer: ReturnType<typeof setTimeout> | undefined
  turnOpen: boolean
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
      handleStubLine(state, buffered.slice(0, newline))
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
