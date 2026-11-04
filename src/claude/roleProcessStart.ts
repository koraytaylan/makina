/**
 * Starts one role process: validates the spec, writes its state files and record, spawns the claude command line and runs the initialize handshake.
 */

import { mkdir, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { env as processEnvironment } from "node:process"
import { asRefusal, errorMessage, refusalReason } from "../errorMessage.ts"
import {
  canonicalPath,
  lstatIfPresent,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  readBoundedStateFile,
  unlessMissing,
  writeFileAtomic,
} from "../fsPath.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { inPathTree } from "../planPaths.ts"
import { isPlainRecord } from "../record.ts"
import { roleWritableScope } from "../roleCheckoutOnly.ts"
import { ownWritableTrees } from "../roleConfinement.ts"
import { CLAUDE_HOME_DIRECTORY } from "../roleHomeTrees.ts"
import { spawnRoleProcess } from "../runShell.ts"
import {
  ROLE_SESSION_ID_PATTERN,
  ROLE_SESSION_ID_REFUSAL,
  type RoleFlags,
  type RoleSpec,
} from "./roleContract.ts"
import {
  ROLE_RULES_DIGEST_VARIABLE,
  ROLE_RULES_VARIABLE,
  roleEnvironment,
  scrubbedEnvironment,
} from "./roleEnv.ts"
import { hardLinkRefusal, type LinkCheck } from "./roleHardLinks.ts"
import { roleArguments } from "./roleProcessArguments.ts"
import { exitedBefore, groupUngroupableError } from "./roleProcessExit.ts"
import { processIdentity } from "./roleProcessIdentity.ts"
import { initializeProblem } from "./roleProcessInit.ts"
import {
  assertRoleNotLive,
  reapRecordedRoleProcess,
  removePidRecord,
  trackRoleProcess,
  writePidRecord,
} from "./roleProcessRegistry.ts"
import { attachListeners } from "./roleProcessStream.ts"
import { rulesFileDigest } from "./roleRules.ts"
import { requireRoleSandbox } from "./roleSandboxStart.ts"
import {
  type ChildProcess,
  failSession,
  ROLE_START_TIMEOUT_MS,
  type Session,
  sendControl,
  settlesWithin,
  TERMINATE_GRACE_MS,
} from "./roleSession.ts"
import { protectedRolePaths, protectedStateRolePaths } from "./roleSettings.ts"

/** The variable that turns the CLI's auto memory off for a role process, and its value to set it to. */
const AUTO_MEMORY_VARIABLE = "CLAUDE_CODE_DISABLE_AUTO_MEMORY"

const AUTO_MEMORY_OFF = "1"

const MCP_CONFIG_FILE = "mcp.json"

const RULES_FILE = "rules.json"

/** The directory of Claude's per-project transcripts under its configuration directory. */
const CLAUDE_PROJECTS_DIRECTORY = "projects"
const TRANSCRIPT_SUFFIX = ".jsonl"

const ROLE_RECORD_FILE = "role.json"
/** Largest role record read back: the record is a few keys, so this bound only refuses a runaway file. */
const MAX_ROLE_RECORD_BYTES = 65_536

/** The refusal for a state directory whose role record lacks a string session id or a boolean turn marker. */
const ROLE_RECORD_MALFORMED = "role record in the state directory is malformed"

/**
 * The refusal for a child without a pid. Node reports why a spawn failed (a missing executable, a nonexistent
 * working directory) on its `error` event, which follows the spawn call asynchronously, and `close` follows
 * every spawn error, so the wait settles on one of them.
 */
function awaitSpawnFailure(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => {
    child.once("error", (error) =>
      resolve(`role process could not be spawned: ${errorMessage(error)}`),
    )
    child.once("close", () => resolve("role process has no pid after spawn"))
  })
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
    throw new Error(asRefusal(await awaitSpawnFailure(child)))
  }
  const startTime = (await processIdentity(pid))?.startTime
  if (startTime === undefined) {
    throw new Error(asRefusal("role process exited before its identity was recorded"))
  }
  await writePidRecord(spec.stateDir, { pid, startTime, sessionId: spec.sessionId })
  // An exit recorded while the record was written ran before the record existed, so the process is never
  // tracked: a tracked process whose exit already ran would stay live forever. When its group could not be
  // signalled the record stays, since it is the only way to reap the surviving group.
  if (session.exitRecord !== undefined) {
    if (session.undeliveredGroup !== undefined) {
      throw groupUngroupableError(session.undeliveredGroup)
    }
    await removePidRecord(spec.stateDir)
    throw new Error(asRefusal(exitedBefore(session, session.exitRecord, "its start completed")))
  }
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
  }
}

/**
 * Checks the state directory's record, if any: it must name this session. A record naming another
 * session refuses the start before anything is written.
 */
async function readRoleRecord(spec: RoleSpec): Promise<void> {
  const text = await readBoundedStateFile(stateFiles(spec.stateDir).role, MAX_ROLE_RECORD_BYTES)
  if (text === undefined) {
    return
  }
  const record = parseJsonText(text)
  if (record === undefined) {
    throw new Error(asRefusal("role record in the state directory is not JSON"))
  }
  if (!isPlainRecord(record) || typeof record.sessionId !== "string") {
    throw new Error(asRefusal(ROLE_RECORD_MALFORMED))
  }
  if (record.sessionId !== spec.sessionId) {
    throw new Error(asRefusal("state directory belongs to another role session"))
  }
}

/**
 * Whether Claude persisted the session's transcript in any project directory under the home's
 * configuration. Claude refuses `--session-id` for an id whose transcript exists and `--resume` for one
 * without, so the transcript alone decides the flag. An unreadable directory refuses the start.
 */
async function transcriptPersisted(sessionId: string, home: string): Promise<boolean> {
  const projects = join(home, CLAUDE_HOME_DIRECTORY, CLAUDE_PROJECTS_DIRECTORY)
  try {
    const names = await unlessMissing(readdir(projects), [])
    const stats = await Promise.all(
      names.map((name) => lstatIfPresent(join(projects, name, `${sessionId}${TRANSCRIPT_SUFFIX}`))),
    )
    return stats.some((stat) => stat?.isFile() === true)
  } catch (error) {
    throw new Error(
      asRefusal(`role transcripts under ${projects} could not be read: ${errorMessage(error)}`),
      { cause: error },
    )
  }
}

/** Refuses a start whose signal aborted, before any process is spawned. */
function throwIfStartAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error(asRefusal("role start was aborted before any process was spawned"))
  }
}

function spawnChild(
  executable: string,
  spec: RoleSpec,
  flags: RoleFlags,
  resuming: boolean,
): ChildProcess {
  const paths = stateFiles(spec.stateDir)
  const environment = roleEnvironment(processEnvironment, spec.env, {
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

/** Writes the state directory's record of the session it belongs to, before the state it names changes. */
function writeRoleRecord(spec: RoleSpec): Promise<void> {
  return writeFileAtomic(
    stateFiles(spec.stateDir).role,
    JSON.stringify({ sessionId: spec.sessionId }),
    { mode: PRIVATE_FILE_MODE },
  )
}

/**
 * The link check of `spec`, in the mask model the role's shell runs under (roleConfinement.ts): its protected trees, the
 * checkout and Git directory a mask may hold, the shared Git directory the shell binds back, and every tree the shell can
 * write. The writable trees are its own (ownWritableTrees) and the scope's (the build directory, declared toolchains,
 * signing home); the scope's pinned programs and scratch directory are read-only or hidden under the shell. The hook
 * derives the scope from the same variables: the scrubbed host environment under the role's own. A role with no
 * confinement can write only its checkout.
 */
async function linkCheckOf(spec: RoleSpec): Promise<LinkCheck> {
  const protectedPaths = protectedRolePaths(spec)
  const stateTrees = protectedStateRolePaths(spec)
  if (spec.confinement === undefined) {
    const checkout = await canonicalPath(spec.cwd)
    return {
      protectedPaths,
      stateTrees,
      roleTrees: [checkout],
      writableTrees: [checkout],
      unwritableTrees: [],
    }
  }
  const variables = { ...scrubbedEnvironment(processEnvironment), ...spec.env }
  const { scope } = await roleWritableScope(spec.confinement, variables)
  const { checkout, gitDirectory, commonDirectory } = spec.confinement
  const writable = [...ownWritableTrees(spec.confinement), ...scope.writable]
  const unwritable = [
    ...(scope.held ?? []),
    ...(scope.scratch === undefined ? [] : [scope.scratch]),
  ]
  const canonical = (paths: readonly string[]) =>
    Promise.all(paths.map((path) => canonicalPath(path)))
  return {
    protectedPaths,
    stateTrees,
    roleTrees: await canonical([checkout, gitDirectory]),
    boundTrees: await canonical([commonDirectory]),
    writableTrees: await canonical(writable),
    unwritableTrees: await canonical(unwritable),
  }
}

/**
 * The refusal for a writable tree of `check` (roleWritableScope's trees and the role's own) that is the filesystem root,
 * holds the home directory or holds a protected path (role state or the plugin's code): the role's shell would then
 * write the home or protected state itself, whatever the masks hide. Undefined when no writable tree does.
 */
export function writableTreeRefusal(check: LinkCheck, home: string): string | undefined {
  for (const tree of check.writableTrees) {
    if (dirname(tree) === tree) {
      return asRefusal(
        `${tree} is the filesystem root, which a role may not write, so the role does not start`,
      )
    }
    if (inPathTree(home, tree)) {
      return asRefusal(
        `writable tree ${tree} holds the home directory ${home}, which a role may not write, so the role does not start`,
      )
    }
    const protectedPath = check.protectedPaths.find((path) => inPathTree(path, tree))
    if (protectedPath !== undefined) {
      return asRefusal(
        `writable tree ${tree} holds protected path ${protectedPath}, which a role may not write, so the role does not start`,
      )
    }
  }
  return undefined
}

/**
 * Refuses the start of `spec` when a writable tree is the filesystem root, holds the home directory or protected state
 * (writableTreeRefusal), or when a writable tree the role can reach holds a second name for a file of its protected
 * state or for its plugin code, or a file of role state has a name the check cannot see (roleHardLinks.ts). The check
 * reads only the trees, so a refused start writes nothing.
 */
async function requireSafeWritableTrees(spec: RoleSpec): Promise<void> {
  const check = await linkCheckOf(spec)
  const home = await canonicalPath(spec.env.HOME || homedir())
  const refusal = writableTreeRefusal(check, home) ?? (await hardLinkRefusal(check))
  if (refusal !== undefined) {
    throw new Error(refusal)
  }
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
  // Before any state is read or written and before any process is spawned: a role without its sandbox never runs.
  await requireRoleSandbox(spec)
  const flags = session.flagsOf(spec)
  await readRoleRecord(spec)
  assertRoleNotLive(spec.sessionId)
  // A record another live engine supervises is left untouched, so this start must not run beside it.
  if ((await reapRecordedRoleProcess(spec.stateDir)) === "owned") {
    throw new Error(
      asRefusal(
        `role session ${spec.sessionId} is still supervised by another live Claude Code process`,
      ),
    )
  }
  // Read only after the previous process is reaped, since that process may still be persisting its transcript.
  // The role's HOME is its own when it names one; the child inherits the host's otherwise.
  const configuredHome: string | undefined = spec.env.HOME
  const resuming = await transcriptPersisted(spec.sessionId, configuredHome ?? homedir())
  // A writable tree that is the root, the home or protected state, or a name for a file of protected state that the
  // role could reach (a checkout name, or one in any writable tree), would let the role change or read that state,
  // so the start is refused here, after the record and transcript checks and before any state is written.
  await requireSafeWritableTrees(spec)
  await mkdir(spec.stateDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const paths = stateFiles(spec.stateDir)
  await writeFileAtomic(paths.mcp, JSON.stringify(flags.mcpConfig), { mode: PRIVATE_FILE_MODE })
  await writeFileAtomic(paths.rules, JSON.stringify(flags.rulesFile), { mode: PRIVATE_FILE_MODE })
  await writeRoleRecord(spec)
  // A stop that landed while the state files were written spawns nothing.
  throwIfStartAborted(signal)
  session.spec = spec
  session.flags = flags
  session.child = spawnChild(session.executable, spec, flags, resuming)
  attachListeners(session, session.child)
  try {
    await launchValidated(session, signal)
  } catch (error) {
    failSession(session, errorMessage(error))
    // The SIGKILL may be undeliverable, so the exit is awaited only for the terminate grace, never unbounded.
    if (!(await settlesWithin(session.exited, TERMINATE_GRACE_MS))) {
      throw new Error(
        asRefusal(
          `role ${spec.sessionId} did not exit within ${TERMINATE_GRACE_MS} ms after its start failed: ${refusalReason(errorMessage(error))}`,
        ),
        { cause: error },
      )
    }
    throw error
  }
}

export {
  AUTO_MEMORY_VARIABLE,
  CLAUDE_PROJECTS_DIRECTORY,
  MAX_ROLE_RECORD_BYTES,
  MCP_CONFIG_FILE,
  ROLE_RECORD_FILE,
  ROLE_RECORD_MALFORMED,
  RULES_FILE,
}
