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
import { exitWithSplitStderr } from "./claudeStubExit.ts"
import {
  HOLDING_TURN_MODES,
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
  emitFloodRecords,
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
    answerInterrupt(state, requestId)
  }
}

/** Answers an interrupt request in the mode's way: a refusal, a late reply, a stopped turn, or a plain acknowledgement. */
function answerInterrupt(state: StubState, requestId: string): void {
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
  if (state.mode === "late-interrupt-refusal") {
    // The turn keeps running, and the refusal arrives only after the host's waiter has given up.
    setTimeout(() => {
      emit({
        type: "control_response",
        response: { subtype: "error", requestId, error: "nothing to interrupt" },
      })
    }, LATE_INTERRUPT_ACK_MS)
    return
  }
  if (state.mode === "interrupt-error" || state.mode === "refused-interrupt-api-error") {
    emit({
      type: "control_response",
      response: { subtype: "error", requestId, error: "nothing to interrupt" },
    })
    if (state.mode === "refused-interrupt-api-error") {
      finishTurn(state, "error_during_execution", "API Error: 529 overloaded")
    }
    return
  }
  emit({
    type: "control_response",
    response: { subtype: "success", requestId, response: {} },
  })
  interruptTurn(state)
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

/**
 * Exits under the turn it has not answered. "flood-exit" first fills the event record to its bound, and its
 * exit waits for the flush so the records land before the process goes.
 */
function exitUnderTurn(mode: string, sessionId: string): void {
  if (mode === "exit-on-turn") {
    process.exit(EXIT_ON_TURN_CODE)
  }
  emitFloodRecords(sessionId, MAX_ROLE_PROCESS_EVENTS)
  process.stdout.write("", () => process.exit(EXIT_ON_TURN_CODE))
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
  if (mode === "exit-on-turn" || mode === "flood-exit") {
    exitUnderTurn(mode, sessionId)
    return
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
  if (HOLDING_TURN_MODES.has(mode)) {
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
