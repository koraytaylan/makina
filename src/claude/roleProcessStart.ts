/**
 * Starts one role process: validates the spec, writes its state files and record, spawns the claude command line and runs the initialize handshake.
 */

import { createWriteStream } from "node:fs"
import { mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { env as hostEnvironment } from "node:process"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  readBoundedStateFile,
  writeFileAtomic,
} from "../fsPath.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import { spawnRoleProcess } from "../runShell.ts"
import {
  ROLE_SESSION_ID_PATTERN,
  ROLE_SESSION_ID_REFUSAL,
  type RoleFlags,
  type RoleSpec,
} from "./roleContract.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE, roleEnvironment } from "./roleEnv.ts"
import { initializeProblem } from "./roleProcessInit.ts"
import {
  assertRoleNotLive,
  processIdentity,
  reapRecordedRoleProcess,
  trackRoleProcess,
  writePidRecord,
} from "./roleProcessRegistry.ts"
import { attachListeners } from "./roleProcessStream.ts"
import { rulesFileDigest } from "./roleRules.ts"
import {
  type ChildProcess,
  failSession,
  ROLE_PERMISSION_MODE,
  ROLE_START_TIMEOUT_MS,
  type Session,
  sendControl,
} from "./roleSession.ts"

/** The variable that turns the CLI's auto memory off for a role process, and its value to set it to. */
const AUTO_MEMORY_VARIABLE = "CLAUDE_CODE_DISABLE_AUTO_MEMORY"

const AUTO_MEMORY_OFF = "1"

/** The only settings sources a role process loads: the user's own, never the writable checkout's project or local files. */
const ROLE_SETTING_SOURCES = "user"

const STREAM_LOG_FILE = "stream.jsonl"

const MCP_CONFIG_FILE = "mcp.json"

const RULES_FILE = "rules.json"

const ROLE_RECORD_FILE = "role.json"
/** Largest role record read back: the record is a few keys, so this bound only refuses a runaway file. */
const MAX_ROLE_RECORD_BYTES = 65_536

/** The refusal for a state directory whose role record lacks a string session id or a boolean turn marker. */
const ROLE_RECORD_MALFORMED = "role record in the state directory is malformed"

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
  const text = await readBoundedStateFile(stateFiles(spec.stateDir).role, MAX_ROLE_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const record = parseJsonText(text)
  if (record === undefined) {
    throw new Error(asRefusal("role record in the state directory is not JSON"))
  }
  if (!isPlainRecord(record) || typeof record.sessionId !== "string") {
    throw new Error(asRefusal(ROLE_RECORD_MALFORMED))
  }
  if (record.sessionId !== spec.sessionId) {
    throw new Error(asRefusal(`state directory belongs to role session ${record.sessionId}`))
  }
  if (typeof record.turnSent !== "boolean") {
    throw new Error(asRefusal(ROLE_RECORD_MALFORMED))
  }
  return { turnSent: record.turnSent }
}

/** Refuses a start whose signal aborted, before any process is spawned. */
function throwIfStartAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error("role start was aborted before any process was spawned")
  }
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
  // Project and local settings live in the role's own writable checkout, so only user settings load.
  args.push(
    "--disable-slash-commands",
    "--setting-sources",
    ROLE_SETTING_SOURCES,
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

/** The session flag of a launch: a resumed session names its transcript, a new one names its id. */
function resumeFlagOf(resuming: boolean): string {
  if (resuming) {
    return "--resume"
  }
  return "--session-id"
}

export async function startSession(
  session: Session,
  spec: RoleSpec,
  signal: AbortSignal,
): Promise<void> {
  if (session.spec !== undefined) {
    throw new Error(asRefusal(`role process for ${session.spec.sessionId} was already started`))
  }
  validateSpec(spec)
  throwIfStartAborted(signal)
  const flags = session.flagsOf(spec)
  const record = await readRoleRecord(spec)
  const resuming = record?.turnSent === true
  assertRoleNotLive(spec.sessionId)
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
  // A stop that landed while the state files were written spawns nothing.
  throwIfStartAborted(signal)
  session.spec = spec
  session.turnSent = resuming
  session.writeAnswer = () => writeRoleRecord(spec, true)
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
 * Writes the record before the state it describes changes. A start whose record names no answered turn
 * is started with `--session-id` (Claude has no transcript to resume), a start after an answered turn
 * with `--resume` (its transcript exists, so `--session-id` would be refused as in use).
 */
export function writeRoleRecord(spec: RoleSpec, turnSent: boolean): Promise<void> {
  return writeFileAtomic(
    stateFiles(spec.stateDir).role,
    JSON.stringify({ sessionId: spec.sessionId, turnSent }),
    { mode: PRIVATE_FILE_MODE },
  )
}

export {
  AUTO_MEMORY_VARIABLE,
  MAX_ROLE_RECORD_BYTES,
  MCP_CONFIG_FILE,
  ROLE_RECORD_FILE,
  ROLE_RECORD_MALFORMED,
  RULES_FILE,
  STREAM_LOG_FILE,
}
