import process from "node:process"
import { errorMessage } from "./errorMessage.ts"
import { LC_ALL_KEY } from "./externalKeys.ts"
import { hostPlatform } from "./hostPlatform.ts"
import type { ProgramRun } from "./runProgram.ts"
import { runProgramAsync, runProgramSync } from "./runProgramSync.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** The program that lists every process with its group and state, and the words that ask it for both. */
const PROCESS_LIST_PROGRAM = "/bin/ps"
const PROCESS_LIST_ARGUMENTS: readonly string[] = ["-A", "-o", "pgid=,stat="]
/** The list's environment: the C locale, so the text it prints is the one parsed here. */
const PROCESS_LIST_ENVIRONMENT: Readonly<Record<string, string>> = { [LC_ALL_KEY]: "C" }
/** How long the process list may take; a list not read in time explains nothing. */
const PROCESS_LIST_TIMEOUT_MS = 5000
/** Bound on the list's output, far above a machine's process table; a longer list explains nothing. */
const PROCESS_LIST_MAX_BYTES = 4_194_304
/** One line of the list: a process group and a state. */
const PROCESS_LIST_LINE = /^(?<group>\d+)\s+(?<state>\S+)$/u
/** The first letter of the state of a process that has ended and awaits its parent. */
const ENDED_STATE = "Z"
/** The wait between two signals of a group that is still ending. */
const GROUP_END_POLL_MS = 50

function classifyGroupMembers(
  pgid: number,
  listing: ProgramRun,
): "ended" | "none" | "running" | "unknown" {
  if (listing.ended !== "exited" || listing.code !== 0) {
    return "unknown"
  }
  const rows = listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => PROCESS_LIST_LINE.exec(line)?.groups)
  if (rows.some((row) => row === undefined)) {
    return "unknown"
  }
  const states = rows.filter((row) => row?.group === String(pgid)).map((row) => row?.state ?? "")
  if (states.length === 0) {
    return "none"
  }
  if (states.every((state) => state.startsWith(ENDED_STATE))) {
    return "ended"
  }
  return "running"
}

/**
 * What the process list says of process group `pgid`: `ended` when it has members and every one has ended and
 * awaits its parent, `none` when it has no member, `running` when one is in any other state. Any doubt answers
 * `unknown`: a list that cannot be read, or a line that is not understood.
 */
function groupMembers(pgid: number): "ended" | "none" | "running" | "unknown" {
  return classifyGroupMembers(
    pgid,
    runProgramSync(PROCESS_LIST_PROGRAM, PROCESS_LIST_ARGUMENTS, {
      variables: PROCESS_LIST_ENVIRONMENT,
      timeoutMs: PROCESS_LIST_TIMEOUT_MS,
      maxBytes: PROCESS_LIST_MAX_BYTES,
    }),
  )
}

async function groupMembersAsync(pgid: number): Promise<"ended" | "none" | "running" | "unknown"> {
  return classifyGroupMembers(
    pgid,
    await runProgramAsync(
      PROCESS_LIST_PROGRAM,
      PROCESS_LIST_ARGUMENTS,
      {
        variables: PROCESS_LIST_ENVIRONMENT,
        timeoutMs: PROCESS_LIST_TIMEOUT_MS,
        maxBytes: PROCESS_LIST_MAX_BYTES,
      },
      (pid) => {
        deliverToProcessGroup(pid, "SIGKILL")
      },
    ),
  )
}

/** Sends `signal` (0 only probes) to process group `pid`, returning the failure or undefined. */
function deliverToProcessGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
): NodeJS.ErrnoException | undefined {
  try {
    process.kill(-pid, signal)
    return undefined
  } catch (error) {
    return error as NodeJS.ErrnoException
  }
}

/**
 * {@link deliverToProcessGroup}, with the one refusal macOS gives for two different groups told apart. macOS
 * answers EPERM both for a group of another user and for a group whose every member has already ended and
 * only awaits its parent. Linux takes a signal for the second, and so does this: the process list decides.
 * A group it shows with nothing left running took the signal, one it no longer shows reads as ESRCH, and
 * every other refusal stands.
 */
function resolveMacPermissionFailure(
  pid: number,
  failure: NodeJS.ErrnoException,
  members: "ended" | "none" | "running" | "unknown",
): NodeJS.ErrnoException | undefined {
  if (members === "ended") {
    return undefined
  }
  if (members === "none") {
    const gone: NodeJS.ErrnoException = new Error(`process group ${pid} has no member`)
    gone.code = "ESRCH"
    return gone
  }
  return failure
}

function sendToProcessGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
): NodeJS.ErrnoException | undefined {
  const failure = deliverToProcessGroup(pid, signal)
  if (failure?.code !== "EPERM" || hostPlatform() !== "macos") {
    return failure
  }
  return resolveMacPermissionFailure(pid, failure, groupMembers(pid))
}

async function sendToProcessGroupAsync(
  pid: number,
  signal: NodeJS.Signals | 0,
): Promise<NodeJS.ErrnoException | undefined> {
  const failure = deliverToProcessGroup(pid, signal)
  if (failure?.code !== "EPERM" || hostPlatform() !== "macos") {
    return failure
  }
  return resolveMacPermissionFailure(pid, failure, await groupMembersAsync(pid))
}

/**
 * Delivers `signal` to a process group; an already-empty group is success. Never throws, because
 * it runs from timer, abort and exit callbacks; returns the failure message instead.
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): string | undefined {
  const failure = sendToProcessGroup(pid, signal)
  if (failure === undefined || failure.code === "ESRCH") {
    return undefined
  }
  return errorMessage(failure)
}

/** Async variant of {@link signalProcessGroup} avoiding synchronous `/bin/ps` on macOS `EPERM`. */
async function signalProcessGroupAsync(
  pid: number,
  signal: NodeJS.Signals,
): Promise<string | undefined> {
  const failure = await sendToProcessGroupAsync(pid, signal)
  if (failure === undefined || failure.code === "ESRCH") {
    return undefined
  }
  return errorMessage(failure)
}

/**
 * Whether any process still belongs to process group `pgid`; a permission failure counts as alive, and so
 * does a member that has ended and still awaits its parent, on macOS as on Linux.
 */
function processGroupAlive(pgid: number): boolean {
  return sendToProcessGroup(pgid, 0)?.code !== "ESRCH"
}

/**
 * Whether process group `pgid`, already sent SIGKILL, is gone within `deadlineMs`. While any member is left it is
 * sent SIGKILL again, so a process forked into the group as the first signal landed ends too. Each probe is the
 * signal itself, which never blocks; a refusal (a member that has ended and awaits its parent, on macOS) counts as
 * a member left, so only the kernel's answer of no such group ends the wait early.
 */
function processGroupEnds(pgid: number, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs
  return repeatSequentially(async () => {
    if (deliverToProcessGroup(pgid, "SIGKILL")?.code === "ESRCH") {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await Bun.sleep(GROUP_END_POLL_MS)
    return REPEAT
  })
}

export { processGroupAlive, processGroupEnds, signalProcessGroup, signalProcessGroupAsync }
