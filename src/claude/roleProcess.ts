/**
 * One role's headless Claude Code process: spawned in its checkout with the role's flags and scrubbed
 * environment, driven over stream-json (one turn in flight at a time), interrupted with a control
 * request, and shut down by stdin close, then SIGTERM, then SIGKILL. Every stream record is checked
 * against the role's spec and flags; any violation kills the process group and fails the turn in
 * flight.
 *
 * `system/init` is emitted only after a stdin message (verified on Claude Code 2.1.312), so start
 * validates the `initialize` control response (permission mode and pid), and every init is validated
 * before its turn's result is accepted.
 */

import type { ChildProcessByStdio } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createWriteStream, type WriteStream } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { env as hostEnvironment } from "node:process"
import type { Readable, Writable } from "node:stream"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "../excerpt.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "../fsPath.ts"
import { ignoreRejection } from "../noop.ts"
import { isPlainRecord } from "../record.ts"
import { spawnRoleProcess } from "../runShell.ts"
import type { TurnOutcome } from "../sessionShapes.ts"
import { emptyTokens, sumTokens, type TokenTotals, totalTokens } from "../tokenUsage.ts"
import {
  CONTEXT_WINDOW_SUFFIX,
  type CreateRoleProcess,
  ROLE_SESSION_ID_PATTERN,
  ROLE_SESSION_ID_REFUSAL,
  type RoleEvent,
  type RoleFlags,
  type RoleProcess,
  type RoleSpec,
} from "./roleContract.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE, roleEnvironment } from "./roleEnv.ts"
import {
  isRoleProcessLive,
  processIdentity,
  reapRecordedRoleProcess,
  removePidRecord,
  signalRoleGroup,
  trackRoleProcess,
  untrackRoleProcess,
  writePidRecord,
} from "./roleProcessRegistry.ts"
import { rulesFileDigest } from "./roleRules.ts"
import {
  parseRoleStreamLine,
  type RoleControlLine,
  type RoleInitLine,
  type RoleResultLine,
  type RoleStreamLine,
  wireLine,
} from "./roleStream.ts"

/** Derives a role's flags from its spec; production passes the rules module's roleFlags. */
type RoleFlagsOf = (spec: RoleSpec) => RoleFlags

type TurnEvent = Extract<RoleEvent, { kind: "turn" }>
type ExitEvent = Extract<RoleEvent, { kind: "exit" }>
type ChildProcess = ChildProcessByStdio<Writable, Readable, Readable>
type TurnResult = Pick<TurnEvent, "outcome" | "error" | "tokens">
type JsonRecord = Record<string, unknown>

const ROLE_PERMISSION_MODE = "dontAsk"
/** Bound on one stream-json record read from the process's stdout. */
const MAX_ROLE_STREAM_LINE_BYTES = 4_194_304
/** Bound on one turn's text written to the process's stdin. */
const MAX_ROLE_TURN_BYTES = 1_048_576
const ROLE_START_TIMEOUT_MS = 30_000
const ROLE_CONTROL_TIMEOUT_MS = 30_000
/** Most events one role process records for its lifetime; past it the process fails closed. */
const MAX_ROLE_PROCESS_EVENTS = 100_000
/** Control requests whose waiter gave up (abort or timeout) and may still be answered; more than this fails the process. */
const MAX_ABANDONED_CONTROL_REQUESTS = 64
/** Grace after the process exits for its last stdout records to drain before the process settles. */
const STREAM_DRAIN_MS = 2000
/** Time a SIGTERMed process has to exit before its group is SIGKILLed. */
const TERMINATE_GRACE_MS = 5000
/** The variable that turns the CLI's auto memory off for a role process, and its value to set it to. */
const AUTO_MEMORY_VARIABLE = "CLAUDE_CODE_DISABLE_AUTO_MEMORY"
const AUTO_MEMORY_OFF = "1"
const NEWLINE = 0x0a
const STREAM_LOG_FILE = "stream.jsonl"
const MCP_CONFIG_FILE = "mcp.json"
const RULES_FILE = "rules.json"
const ROLE_RECORD_FILE = "role.json"

interface Turn {
  readonly admissionId: string
  /** Index in the process's events of the turn's first event; its assistant records are the turn's own. */
  readonly eventStart: number
  interruptRequested: boolean
  initValidated: boolean
  readonly done: Promise<TurnEvent>
  readonly settle: (event: TurnEvent) => void
}

interface ControlWaiter {
  readonly resolve: (response: JsonRecord) => void
  readonly reject: (error: Error) => void
}

/** Mutable state of one role process; every transition goes through the functions below. */
/** Signals a process group; returns the failure text, or undefined when the signal was delivered or the group is gone. */
type GroupSignal = (pid: number, signal: NodeJS.Signals) => string | undefined

interface Session {
  readonly executable: string
  readonly flagsOf: RoleFlagsOf
  /** Delivers a signal to the role's process group; a failure is its text. */
  readonly signalGroup: GroupSignal
  readonly events: RoleEvent[]
  readonly turns: Map<string, Turn>
  readonly controls: Map<string, ControlWaiter>
  /** Request ids whose waiter gave up while the process may still acknowledge them; their late reply is accepted. */
  readonly abandoned: Set<string>
  readonly exited: Promise<ExitEvent>
  readonly resolveExited: (event: ExitEvent) => void
  readonly rejectExited: (error: Error) => void
  handle: RoleProcess | undefined
  spec: RoleSpec | undefined
  flags: RoleFlags | undefined
  child: ChildProcess | undefined
  streamLog: WriteStream | undefined
  pendingTurn: Turn | undefined
  /** Whether a user turn was written, so Claude holds a transcript that only `--resume` can continue. */
  turnSent: boolean
  failure: string | undefined
  closing: boolean
  exitRecord: ExitEvent | undefined
  finished: boolean
  drainTimer: ReturnType<typeof setTimeout> | undefined
  stderrTail: string
}

/** The factory the engine uses: each call yields a process for one role session, started later. */
function createRoleProcessFactory(
  flagsOf: RoleFlagsOf,
  signalGroup: GroupSignal = signalRoleGroup,
): CreateRoleProcess {
  return (executable) => newRoleProcess(executable, flagsOf, signalGroup)
}

function newRoleProcess(
  executable: string,
  flagsOf: RoleFlagsOf,
  signalGroup: GroupSignal,
): RoleProcess {
  let resolveExited: (event: ExitEvent) => void = () => undefined
  let rejectExited: (error: Error) => void = () => undefined
  const exited = new Promise<ExitEvent>((resolve, reject) => {
    resolveExited = resolve
    rejectExited = reject
  })
  // Callers that await `exited` still receive a rejection; this only marks it handled when nobody does.
  ignoreRejection(exited)
  const session: Session = {
    executable,
    flagsOf,
    signalGroup,
    events: [],
    turns: new Map(),
    controls: new Map(),
    abandoned: new Set(),
    exited,
    resolveExited,
    rejectExited,
    handle: undefined,
    spec: undefined,
    flags: undefined,
    child: undefined,
    streamLog: undefined,
    pendingTurn: undefined,
    turnSent: false,
    failure: undefined,
    closing: false,
    exitRecord: undefined,
    finished: false,
    drainTimer: undefined,
    stderrTail: "",
  }
  const handle: RoleProcess = {
    // The session id is known only once start receives the spec; it reads "" before that.
    get sessionId() {
      return session.spec?.sessionId ?? ""
    },
    start: (spec, signal) => startSession(session, spec, signal),
    send: (admissionId, text) => sendTurn(session, admissionId, text),
    awaitTurn: (admissionId, signal) => awaitTurn(session, admissionId, signal),
    events: () => session.events,
    interrupt: (signal) => interruptSession(session, signal),
    close: (graceMs) => closeSession(session, graceMs),
    exited,
  }
  session.handle = handle
  return handle
}

async function startSession(session: Session, spec: RoleSpec, signal: AbortSignal): Promise<void> {
  if (session.spec !== undefined) {
    throw new Error(asRefusal(`role process for ${session.spec.sessionId} was already started`))
  }
  validateSpec(spec)
  if (signal.aborted) {
    throw new Error("role start was aborted before any process was spawned")
  }
  const flags = session.flagsOf(spec)
  const record = await readRoleRecord(spec)
  const resuming = record?.turnSent === true
  if (isRoleProcessLive(spec.sessionId)) {
    throw new Error(asRefusal(`a role process is already live for session ${spec.sessionId}`))
  }
  // A record another live engine supervises is left untouched, so this start must not run beside it.
  if ((await reapRecordedRoleProcess(spec.stateDir)) === "owned") {
    throw new Error(
      asRefusal(`role session ${spec.sessionId} is still supervised by another live engine`),
    )
  }
  await mkdir(spec.stateDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const paths = stateFiles(spec.stateDir)
  await writeFileAtomic(paths.mcp, JSON.stringify(flags.mcpConfig), { mode: PRIVATE_FILE_MODE })
  await writeFileAtomic(paths.rules, JSON.stringify(flags.rulesFile), { mode: PRIVATE_FILE_MODE })
  if (record === undefined) {
    await writeRoleRecord(spec, false)
  }
  session.spec = spec
  session.turnSent = resuming
  session.flags = flags
  session.child = spawnChild(session.executable, spec, flags, resuming)
  session.streamLog = createWriteStream(paths.stream, { flags: "a", mode: PRIVATE_FILE_MODE })
  session.streamLog.on("error", (error) =>
    failSession(session, `role stream log failed: ${errorMessage(error)}`),
  )
  attachListeners(session, session.child)
  try {
    await launchValidated(session, signal)
  } catch (error) {
    failSession(session, errorMessage(error))
    await session.exited.catch(() => undefined)
    throw error
  }
}

/**
 * Records the process's identity, tracks it, and runs the initialize handshake. Any failure throws
 * to {@link startSession}, which kills the group and waits for the exit.
 */
async function launchValidated(session: Session, signal: AbortSignal): Promise<void> {
  const { spec, flags, child, handle } = session
  if (spec === undefined || flags === undefined || child === undefined || handle === undefined) {
    throw new Error(asRefusal("role process was not spawned"))
  }
  const { pid } = child
  if (pid === undefined) {
    throw new Error(asRefusal("role process has no pid after spawn"))
  }
  const startTime = (await processIdentity(pid))?.startTime
  if (startTime === undefined) {
    throw new Error(asRefusal("role process exited before its identity was recorded"))
  }
  await writePidRecord(spec.stateDir, { pid, startTime, sessionId: spec.sessionId })
  trackRoleProcess(handle)
  const response = await sendControl(
    session,
    { subtype: "initialize" },
    signal,
    ROLE_START_TIMEOUT_MS,
  )
  const problem = initializeProblem(response, pid)
  if (problem !== undefined) {
    throw new Error(asRefusal(problem))
  }
}

function validateSpec(spec: RoleSpec): void {
  if (!ROLE_SESSION_ID_PATTERN.test(spec.sessionId)) {
    throw new Error(asRefusal(ROLE_SESSION_ID_REFUSAL))
  }
  if (!isAbsolute(spec.cwd)) {
    throw new Error(asRefusal("role cwd is not an absolute path"))
  }
  if (!isAbsolute(spec.stateDir)) {
    throw new Error(asRefusal("role state directory is not absolute"))
  }
  if (spec.pin.model === "") {
    throw new Error(asRefusal("role model pin is empty"))
  }
}

function stateFiles(stateDir: string) {
  return {
    mcp: join(stateDir, MCP_CONFIG_FILE),
    rules: join(stateDir, RULES_FILE),
    role: join(stateDir, ROLE_RECORD_FILE),
    stream: join(stateDir, STREAM_LOG_FILE),
  }
}

/**
 * The state directory's record: undefined when the role never started, else whether a turn was
 * written. A record naming another session refuses the start before anything is written.
 */
async function readRoleRecord(spec: RoleSpec): Promise<{ readonly turnSent: boolean } | undefined> {
  const text = await unlessMissing(readFile(stateFiles(spec.stateDir).role, "utf8"))
  if (text === undefined) {
    return undefined
  }
  let record: unknown
  try {
    record = JSON.parse(text)
  } catch (error) {
    throw new Error(asRefusal("role record in the state directory is not JSON"), { cause: error })
  }
  if (!isPlainRecord(record) || typeof record.sessionId !== "string") {
    throw new Error(asRefusal("role record in the state directory is malformed"))
  }
  if (record.sessionId !== spec.sessionId) {
    throw new Error(asRefusal(`state directory belongs to role session ${record.sessionId}`))
  }
  if (typeof record.turnSent !== "boolean") {
    throw new Error(asRefusal("role record in the state directory is malformed"))
  }
  return { turnSent: record.turnSent }
}

/**
 * Writes the record before the state it describes changes. A turn-less start is restarted with
 * `--session-id` (Claude has no transcript to resume), a start after a written turn with `--resume`
 * (its transcript exists, so `--session-id` would be refused as in use).
 */
function writeRoleRecord(spec: RoleSpec, turnSent: boolean): Promise<void> {
  return writeFileAtomic(
    stateFiles(spec.stateDir).role,
    JSON.stringify({ sessionId: spec.sessionId, turnSent }),
    { mode: PRIVATE_FILE_MODE },
  )
}

function spawnChild(
  executable: string,
  spec: RoleSpec,
  flags: RoleFlags,
  resuming: boolean,
): ChildProcess {
  const paths = stateFiles(spec.stateDir)
  const environment = roleEnvironment(hostEnvironment, spec.env, {
    [ROLE_RULES_VARIABLE]: paths.rules,
    [ROLE_RULES_DIGEST_VARIABLE]: rulesFileDigest(flags.rulesFile),
    [AUTO_MEMORY_VARIABLE]: AUTO_MEMORY_OFF,
  })
  const args = roleArguments(spec, flags, paths.mcp, resuming)
  try {
    return spawnRoleProcess(executable, args, { cwd: spec.cwd, env: environment })
  } catch (error) {
    throw new Error(asRefusal(`role process could not be spawned: ${errorMessage(error)}`), {
      cause: error,
    })
  }
}

/** The claude command line for one role; the MCP config travels as a private file, never in argv. */
function roleArguments(
  spec: RoleSpec,
  flags: RoleFlags,
  mcpConfigPath: string,
  resuming: boolean,
): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    spec.pin.model,
    "--effort",
    spec.pin.effort,
    "--permission-mode",
    ROLE_PERMISSION_MODE,
  ]
  if (flags.allowedTools.length > 0) {
    args.push(`--allowedTools=${flags.allowedTools.join(",")}`)
  }
  if (flags.disallowedTools.length > 0) {
    args.push(`--disallowedTools=${flags.disallowedTools.join(",")}`)
  }
  // Skills and commands are the user's, not the role's, and auto memory is never read into a role.
  args.push(
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(flags.settings),
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigPath,
    resumeFlagOf(resuming),
    spec.sessionId,
  )
  return args
}

function attachListeners(session: Session, child: ChildProcess): void {
  readStdout(session, child.stdout)
  child.stderr.on("data", (chunk: Buffer) => {
    session.stderrTail = excerpt(
      session.stderrTail + chunk.toString("utf8"),
      MAX_ROLE_SUMMARY_CHARACTERS,
    )
  })
  child.once("error", (error) => failSession(session, `role process error: ${errorMessage(error)}`))
  child.stdin.on("error", (error) =>
    failSession(session, `role stdin failed: ${errorMessage(error)}`),
  )
  child.once("exit", (code, signal) => onExit(session, child, code, signal))
  // "close" follows every exit and every spawn error, so it always settles the process.
  child.once("close", (code, signal) => {
    session.exitRecord ??= { kind: "exit", code, signal }
    finish(session)
  })
}

/** Splits stdout on newlines by bytes, so each record decodes whole; an oversized record fails the process. */
function readStdout(session: Session, stdout: Readable): void {
  let pending: Buffer = Buffer.alloc(0)
  stdout.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    let newline = pending.indexOf(NEWLINE)
    while (newline !== -1 && session.failure === undefined) {
      const line = pending.subarray(0, newline).toString("utf8")
      pending = pending.subarray(newline + 1)
      handleLine(session, line)
      newline = pending.indexOf(NEWLINE)
    }
    if (session.failure === undefined && pending.length > MAX_ROLE_STREAM_LINE_BYTES) {
      failSession(session, `role stream record exceeded ${MAX_ROLE_STREAM_LINE_BYTES} bytes`)
    }
  })
}

function handleLine(session: Session, raw: string): void {
  const line = raw.trim()
  if (line === "") {
    return
  }
  session.streamLog?.write(`${line}\n`)
  let parsed: RoleStreamLine
  try {
    parsed = parseRoleStreamLine(line)
  } catch (error) {
    failSession(session, `role stream record is malformed: ${errorMessage(error)}`)
    return
  }
  dispatch(session, parsed)
}

function dispatch(session: Session, line: RoleStreamLine): void {
  if (line.kind === "init") {
    checkInit(session, line)
  } else if (line.kind === "result") {
    completeTurn(session, line)
  } else if (line.kind === "control") {
    answerControl(session, line)
  } else if (line.kind === "event") {
    recordEvent(session, line.event)
  }
}

function checkInit(session: Session, init: RoleInitLine): void {
  const { spec, flags } = session
  if (spec === undefined || flags === undefined) {
    return
  }
  const problem = initProblem(init, spec, flags)
  if (problem !== undefined) {
    failSession(session, problem)
    return
  }
  if (session.pendingTurn !== undefined) {
    session.pendingTurn.initValidated = true
  }
}

/** Reasons a stream init does not match the role; undefined when it is acceptable. */
function initProblem(init: RoleInitLine, spec: RoleSpec, flags: RoleFlags): string | undefined {
  if (init.sessionId !== spec.sessionId) {
    return `role init reports session ${init.sessionId}, not ${spec.sessionId}`
  }
  if (init.cwd !== spec.cwd) {
    return `role init reports cwd ${init.cwd}, not the role checkout`
  }
  if (init.permissionMode !== ROLE_PERMISSION_MODE) {
    return `role init reports permission mode ${init.permissionMode}, not ${ROLE_PERMISSION_MODE}`
  }
  if (!modelMatches(init.model, spec.pin.model)) {
    return `role init reports model ${init.model}, not the pinned ${spec.pin.model}`
  }
  const denied = init.tools.filter((tool) => flags.disallowedTools.includes(tool))
  if (denied.length > 0) {
    return `role init offers denied tools: ${denied.join(", ")}`
  }
  return mcpProblem(init, flags)
}

/** The session flag of a launch: a resumed session names its transcript, a new one names its id. */
function resumeFlagOf(resuming: boolean): string {
  if (resuming) {
    return "--resume"
  }
  return "--session-id"
}

function modelMatches(reported: string, pinned: string): boolean {
  let alias = pinned
  if (pinned.endsWith(CONTEXT_WINDOW_SUFFIX)) {
    alias = pinned.slice(0, -CONTEXT_WINDOW_SUFFIX.length)
  }
  return reported === alias || reported.includes(alias)
}

/** Every configured MCP server must be listed connected, and nothing unconfigured may be listed. */
function mcpProblem(init: RoleInitLine, flags: RoleFlags): string | undefined {
  const configured = configuredServers(flags)
  for (const server of init.mcpServers) {
    if (!configured.includes(server.name)) {
      return `role init lists MCP server ${server.name}, which the role does not configure`
    }
    if (server.status !== "connected") {
      return `role MCP server ${server.name} is ${server.status}, not connected`
    }
  }
  const listed = new Set(init.mcpServers.map((server) => server.name))
  const missing = configured.find((name) => !listed.has(name))
  if (missing === undefined) {
    return undefined
  }
  return `role init does not report MCP server ${missing}`
}

function configuredServers(flags: RoleFlags): string[] {
  const servers = flags.mcpConfig.mcpServers
  if (!isPlainRecord(servers)) {
    return []
  }
  return Object.keys(servers)
}

/** The initialize reply must name the permission mode and the pid of the process this role spawned. */
function initializeProblem(response: JsonRecord, pid: number): string | undefined {
  const { current_permission_mode: mode, pid: reportedPid } = response
  if (mode !== ROLE_PERMISSION_MODE) {
    return `role initialize reports permission mode ${String(mode)}, not ${ROLE_PERMISSION_MODE}`
  }
  if (reportedPid !== pid) {
    return `role initialize reports pid ${String(reportedPid)}, not the spawned ${pid}`
  }
  return undefined
}

function completeTurn(session: Session, result: RoleResultLine): void {
  const turn = session.pendingTurn
  if (turn === undefined) {
    failSession(session, "role result arrived with no turn in flight")
    return
  }
  if (session.spec?.sessionId !== result.sessionId) {
    failSession(session, `role result reports session ${result.sessionId}`)
    return
  }
  if (!turn.initValidated) {
    failSession(session, "role result arrived before its init was validated")
    return
  }
  const interrupted = (turn.interruptRequested || session.closing) && result.outcome !== "succeeded"
  let outcome: TurnOutcome = result.outcome
  if (interrupted) {
    outcome = "interrupted"
  }
  settleTurn(session, turn, {
    outcome,
    error: result.error,
    tokens: settledTokens(session, turn, result.tokens),
  })
}

function settleTurn(session: Session, turn: Turn, result: TurnResult): void {
  if (session.pendingTurn === turn) {
    session.pendingTurn = undefined
  }
  const event: TurnEvent = { kind: "turn", admissionId: turn.admissionId, ...result }
  recordEvent(session, event)
  turn.settle(event)
}

/**
 * Appends one event to the process's record. A process past its bound fails closed: the event is
 * dropped and the process is killed, so the record never grows without limit.
 */
function recordEvent(session: Session, event: RoleEvent): void {
  if (session.events.length >= MAX_ROLE_PROCESS_EVENTS) {
    failSession(session, `role process recorded more than ${MAX_ROLE_PROCESS_EVENTS} events`)
    return
  }
  session.events.push(event)
}

function answerControl(session: Session, line: RoleControlLine): void {
  if (session.abandoned.delete(line.requestId)) {
    // The interrupt was delivered; its waiter had already given up, and the process stays usable.
    return
  }
  const waiter = session.controls.get(line.requestId)
  if (waiter === undefined) {
    failSession(session, "role control response answers no request the engine sent")
    return
  }
  session.controls.delete(line.requestId)
  if (line.error === undefined) {
    waiter.resolve(line.response)
  } else {
    waiter.reject(new Error(asRefusal(`role control request refused: ${line.error}`)))
  }
}

/** Records the first failure and kills the group; the exit then settles the turn in flight. */
function failSession(session: Session, message: string): void {
  session.failure ??= message
  if (session.child?.pid !== undefined && session.exitRecord === undefined) {
    recordGroupSignal(session, session.signalGroup(session.child.pid, "SIGKILL"))
  }
}

/** Reaps leftovers in the group the moment the leader exits, then waits a bounded time for stdio to drain. */
function onExit(
  session: Session,
  child: ChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  session.exitRecord = { kind: "exit", code, signal }
  if (child.pid !== undefined) {
    recordGroupSignal(session, session.signalGroup(child.pid, "SIGKILL"))
  }
  session.drainTimer = setTimeout(() => finish(session), STREAM_DRAIN_MS)
}

/** Settles the process once: the turn in flight, pending controls, the pid record and the exit. */
function finish(session: Session): void {
  if (session.finished || session.exitRecord === undefined) {
    return
  }
  session.finished = true
  clearTimeout(session.drainTimer)
  session.streamLog?.end()
  session.child?.stdout.destroy()
  session.child?.stderr.destroy()
  const exit = session.exitRecord
  recordEvent(session, exit)
  const turn = session.pendingTurn
  if (turn !== undefined) {
    let outcome: TurnOutcome = "failed"
    if (session.closing) {
      outcome = "interrupted"
    }
    settleTurn(session, turn, {
      outcome,
      error: exitMessage(session, exit),
      tokens: settledTokens(session, turn, emptyTokens()),
    })
  }
  for (const [id, waiter] of session.controls) {
    session.controls.delete(id)
    waiter.reject(new Error(asRefusal("role process exited before answering a control request")))
  }
  if (session.handle !== undefined && session.child !== undefined) {
    untrackRoleProcess(session.handle)
  }
  removeRecordOf(session).then(
    () => session.resolveExited(exit),
    (error: unknown) => session.rejectExited(new Error(errorMessage(error))),
  )
}

function exitMessage(session: Session, exit: ExitEvent): string {
  if (session.failure !== undefined) {
    return session.failure
  }
  const status = exitStatusOf(exit)
  const tail = session.stderrTail.trim()
  return `role process exited with ${status} before its turn result${tailDetailOf(tail)}`
}

/** Removes the pid record of a session that started, and settles at once for one that never did. */
function removeRecordOf(session: Session): Promise<void> {
  if (session.spec === undefined) {
    return Promise.resolve()
  }
  return removePidRecord(session.spec.stateDir)
}

/** How a process exit ended: its signal, or else its exit code. */
function exitStatusOf(exit: ExitEvent): string {
  if (exit.signal !== null) {
    return `signal ${exit.signal}`
  }
  return `code ${String(exit.code)}`
}

/** The stderr tail appended to an exit message, empty when there is none. */
function tailDetailOf(tail: string): string {
  if (tail === "") {
    return ""
  }
  return `: ${tail}`
}

async function sendTurn(session: Session, admissionId: string, text: string): Promise<void> {
  requireLive(session)
  if (admissionId === "") {
    throw new Error(asRefusal("turn admission id is empty"))
  }
  if (text === "") {
    throw new Error(asRefusal("turn text is empty"))
  }
  if (Buffer.byteLength(text, "utf8") > MAX_ROLE_TURN_BYTES) {
    throw new Error(asRefusal(`turn text exceeds ${MAX_ROLE_TURN_BYTES} bytes`))
  }
  if (session.turns.has(admissionId)) {
    throw new Error(asRefusal(`admission ${admissionId} was already sent`))
  }
  if (session.pendingTurn !== undefined) {
    throw new Error(asRefusal("a turn is already in flight; one turn runs at a time"))
  }
  if (!session.turnSent) {
    if (session.spec === undefined) {
      throw new Error(asRefusal("role process was not started"))
    }
    await writeRoleRecord(session.spec, true)
    session.turnSent = true
  }
  const turn = newTurn(admissionId, session.events.length)
  session.turns.set(admissionId, turn)
  session.pendingTurn = turn
  await writeLine(session, {
    type: "user",
    message: { role: "user", content: text },
    parentToolUseId: null,
    sessionId: "",
  })
}

function newTurn(admissionId: string, eventStart: number): Turn {
  let settle: (event: TurnEvent) => void = () => undefined
  const done = new Promise<TurnEvent>((resolve) => {
    settle = resolve
  })
  return { admissionId, eventStart, interruptRequested: false, initValidated: false, done, settle }
}

/**
 * The turn's billed usage: the result's total, or, when the result reports none (an interrupted turn
 * does), the sum of its assistant messages' usage, counting each message once with its last record.
 */
function settledTokens(session: Session, turn: Turn, reported: TokenTotals): TokenTotals {
  if (totalTokens(reported) > 0) {
    return reported
  }
  const perMessage = new Map<string, TokenTotals>()
  for (const event of session.events.slice(turn.eventStart)) {
    if (event.kind === "assistant") {
      perMessage.set(event.messageId, event.tokens)
    }
  }
  return sumTokens(perMessage.values())
}

/** Resolves with the turn's event; an abort rejects only this wait, and the turn keeps running. */
function awaitTurn(session: Session, admissionId: string, signal: AbortSignal): Promise<TurnEvent> {
  const turn = session.turns.get(admissionId)
  if (turn === undefined) {
    return Promise.reject(new Error(asRefusal(`no turn was admitted as ${admissionId}`)))
  }
  return untilAborted(turn.done, signal)
}

async function interruptSession(session: Session, signal: AbortSignal): Promise<void> {
  requireLive(session)
  if (session.pendingTurn !== undefined) {
    session.pendingTurn.interruptRequested = true
  }
  await sendControl(session, { subtype: "interrupt" }, signal, ROLE_CONTROL_TIMEOUT_MS)
}

async function sendControl(
  session: Session,
  request: JsonRecord,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<JsonRecord> {
  const requestId = randomUUID()
  const reply = new Promise<JsonRecord>((resolve, reject) => {
    session.controls.set(requestId, { resolve, reject })
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(asRefusal(`role control request timed out after ${timeoutMs} ms`)))
    }, timeoutMs)
  })
  try {
    await writeLine(session, { type: "control_request", requestId, request })
    return await untilAborted(Promise.race([reply, deadline]), signal)
  } finally {
    clearTimeout(timer)
    // A waiter still pending here gave up; its acknowledgement may still arrive, so it is remembered.
    if (session.controls.delete(requestId)) {
      abandonControl(session, requestId)
    }
  }
}

/** Remembers a control request whose waiter gave up; too many fail the process rather than grow without bound. */
function abandonControl(session: Session, requestId: string): void {
  if (session.abandoned.size >= MAX_ABANDONED_CONTROL_REQUESTS) {
    failSession(
      session,
      `role process abandoned more than ${MAX_ABANDONED_CONTROL_REQUESTS} control requests`,
    )
    return
  }
  session.abandoned.add(requestId)
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function writeLine(session: Session, record: JsonRecord): Promise<void> {
  const stdin = session.child?.stdin
  if (stdin === undefined || stdin.destroyed || stdin.writableEnded) {
    return Promise.reject(new Error(asRefusal("role stdin is closed")))
  }
  return new Promise((resolve, reject) => {
    stdin.write(`${wireLine(record)}\n`, (error) => {
      if (error) {
        failSession(session, `role stdin write failed: ${errorMessage(error)}`)
        reject(error)
        return
      }
      resolve()
    })
  })
}

function requireLive(session: Session): void {
  if (session.spec === undefined) {
    throw new Error(asRefusal("role process has not been started"))
  }
  if (session.exitRecord !== undefined || session.failure !== undefined) {
    throw new Error(asRefusal(`role process ${session.spec.sessionId} is no longer running`))
  }
}

/**
 * Stdin close, after interrupting any running turn. The process gets `graceMs` to exit, then SIGTERM,
 * then SIGKILL after {@link TERMINATE_GRACE_MS}; resolves once the process has exited. A process that
 * never started has nothing to close.
 */
async function closeSession(session: Session, graceMs: number): Promise<void> {
  const { child } = session
  if (child === undefined) {
    return
  }
  if (session.exitRecord !== undefined) {
    await session.exited.catch(() => undefined)
    return
  }
  session.closing = true
  if (session.pendingTurn !== undefined) {
    const interrupt = sendControl(
      session,
      { subtype: "interrupt" },
      AbortSignal.timeout(graceMs),
      graceMs,
    )
    ignoreRejection(interrupt)
  }
  child.stdin.end()
  if (!(await settlesWithin(session.exited, graceMs))) {
    await terminateGroup(session, child.pid)
  }
  await session.exited
}

/**
 * Terminates a role's group after its stdin close went unanswered: SIGTERM, then SIGKILL after the
 * terminate grace. A SIGKILL that still leaves the process running is refused with its failure.
 */
async function terminateGroup(session: Session, pid: number | undefined): Promise<void> {
  if (pid === undefined) {
    return
  }
  recordGroupSignal(session, session.signalGroup(pid, "SIGTERM"))
  if (await settlesWithin(session.exited, TERMINATE_GRACE_MS)) {
    return
  }
  const killFailure = session.signalGroup(pid, "SIGKILL")
  if (!(await settlesWithin(session.exited, TERMINATE_GRACE_MS))) {
    let detail = ""
    if (killFailure !== undefined) {
      detail = `: ${killFailure}`
    }
    throw new Error(asRefusal(`role process ${pid} did not exit after SIGKILL${detail}`))
  }
}

/** Keeps a failed group signal on the session, so the teardown outcome names it instead of dropping it. */
function recordGroupSignal(session: Session, failure: string | undefined): void {
  if (failure !== undefined) {
    session.failure ??= asRefusal(`role process group could not be signalled: ${failure}`)
  }
}

/** True when `work` settles within `timeoutMs`; the timer is always cleared. */
async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const settled = work.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([settled, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export type { RoleFlagsOf }
export {
  createRoleProcessFactory,
  MAX_ABANDONED_CONTROL_REQUESTS,
  MAX_ROLE_PROCESS_EVENTS,
  MAX_ROLE_STREAM_LINE_BYTES,
  MAX_ROLE_TURN_BYTES,
  ROLE_CONTROL_TIMEOUT_MS,
  ROLE_PERMISSION_MODE,
  ROLE_START_TIMEOUT_MS,
}
