/**
 * Starts one role process: validates the spec, writes its state files and record, spawns the claude command line and runs the initialize handshake.
 */

import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { asRefusal, errorMessage, refusalReason } from "@makina/core/errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "@makina/core/fsPath.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import {
  ROLE_SESSION_ID_PATTERN,
  ROLE_SESSION_ID_REFUSAL,
  type RoleFlags,
  type RoleSpec,
} from "./roleContract.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE, roleEnvironment } from "./roleEnv.ts"
import { writeShellScope } from "./roleHookShell.ts"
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
import {
  readRoleRecord,
  stateFiles,
  transcriptPersisted,
  writeRoleRecord,
} from "./roleProcessStateFiles.ts"
import { attachListeners } from "./roleProcessStream.ts"
import { requireSafeWritableTrees } from "./roleProcessWritable.ts"
import { parseRoleRulesFile, type RoleRulesFile, rulesFileDigest } from "./roleRules.ts"
import { requireRoleSandbox } from "./roleSandboxStart.ts"
import {
  type ChildProcess,
  ROLE_START_TIMEOUT_MS,
  type Session,
  TERMINATE_GRACE_MS,
} from "./roleSession.ts"
import { failSession } from "./roleSessionRecords.ts"
import { sendControl, settlesWithin } from "./roleSessionWrites.ts"

/** The variable that turns the CLI's auto memory off for a role process, and its value to set it to. */
const AUTO_MEMORY_VARIABLE = "CLAUDE_CODE_DISABLE_AUTO_MEMORY"

const AUTO_MEMORY_OFF = "1"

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
  const environment = roleEnvironment(hostEnvironment(), spec.env, {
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

function maybeRoleRulesFile(value: unknown): RoleRulesFile | undefined {
  try {
    return parseRoleRulesFile(value)
  } catch {
    return undefined
  }
}

async function startSession(session: Session, spec: RoleSpec, signal: AbortSignal): Promise<void> {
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
  await requireSafeWritableTrees(spec, signal)
  await mkdir(spec.stateDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const paths = stateFiles(spec.stateDir)
  await writeFileAtomic(paths.mcp, JSON.stringify(flags.mcpConfig), { mode: PRIVATE_FILE_MODE })
  await writeFileAtomic(paths.rules, JSON.stringify(flags.rulesFile), { mode: PRIVATE_FILE_MODE })
  const parsedRules = maybeRoleRulesFile(flags.rulesFile)
  if (parsedRules !== undefined) {
    await writeShellScope(spec.stateDir, parsedRules, rulesFileDigest(flags.rulesFile))
  }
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

export { AUTO_MEMORY_VARIABLE, startSession }
