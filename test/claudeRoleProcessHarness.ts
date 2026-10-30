/**
 * Shared fixtures of the role process suites: a stub launcher, the start and turn helpers, and the
 * process-tree and record readers.
 */

import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readdir, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import type {
  ExitEvent,
  RoleEvent,
  RoleProcess,
  RoleSpec,
  TurnEvent,
} from "../src/claude/roleContract.ts"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import { type GroupSignal, untilAborted } from "../src/claude/roleSession.ts"
import { settleAll } from "../src/dispose.ts"
import { asRefusal, errorMessage } from "../src/errorMessage.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { signalProcessGroup } from "../src/runShell.ts"
import { TMP_VARIABLE } from "./env.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { within } from "./timing.ts"

/** Every role a test started successfully, closed after it so a failed test cannot block the next one's session. */
const startedRoles = new Set<RoleProcess>()
/** Closes every role a finished test started; each test file runs it after every test. */
async function closeStartedRoles(): Promise<void> {
  const roles = [...startedRoles]
  startedRoles.clear()
  await settleAll(
    roles.map((role) => role.close(SHORT_GRACE_MS)),
    (failed) => `${failed} role process(es) failed to close`,
  )
}

const OTHER_SESSION_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a"
const NO_SIGNAL = new AbortController().signal
const EXIT_WAIT_MS = 10_000
const PATH_VARIABLE = "PATH"
/** Modulus that keeps the low nine permission bits of a file mode. */
const OCTAL_MODE_BITS = 0o1000

const CLOSE_GRACE_MS = 1000
/** How long the abandoned-interrupt test waits before its interrupt's own signal gives up. */
const ABANDON_AFTER_MS = 100
const SHORT_GRACE_MS = 100
const IDLE_GRACE_MS = 5000
const INTERRUPT_GRACE_MS = 2000
const ABORT_AFTER_MS = 50
const COMPACT_PRE_TOKENS = 25_563

/** Starts `role` and records it for the afterEach close once the start has succeeded. */
async function startRole(role: RoleProcess, spec: RoleSpec, signal: AbortSignal): Promise<void> {
  await role.start(spec, signal)
  startedRoles.add(role)
}

interface Harness {
  readonly root: string
  readonly spec: RoleSpec
  readonly role: RoleProcess
}

/** A role on the stub, started in a fresh checkout; `env` sets the stub's scenario. */
async function startStub(
  makeScratch: () => Promise<string>,
  env: Record<string, string> = {},
  overrides: Partial<RoleSpec> = {},
  sessionId = randomUUID(),
): Promise<Harness> {
  const root = await realpath(await makeScratch())
  const executable = await writeClaudeLauncher(root)
  const spec = stubSpec(root, sessionId, {
    env: { [TMP_VARIABLE]: join(root, "tmp"), ...env },
    ...overrides,
  })
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  await within(startRole(role, spec, NO_SIGNAL), "start")
  return { root, spec, role }
}

/**
 * A group signaller that cannot deliver `undelivered` (its failure is EPERM) and delivers every other
 * signal for real, so a test can break exactly one step of a process's teardown.
 */
function undeliverableGroupSignal(undelivered: NodeJS.Signals): GroupSignal {
  return (groupPid, signal) => {
    if (signal === undelivered) {
      return "EPERM: injected"
    }
    return signalProcessGroup(groupPid, signal)
  }
}

async function runTurn(role: RoleProcess, admissionId: string, text: string) {
  await within(role.send(admissionId, text, NO_SIGNAL), "send")
  return within(role.awaitTurn(admissionId, NO_SIGNAL), `turn ${admissionId}`)
}

function turnEventsOf(role: RoleProcess): Extract<RoleEvent, { kind: "turn" }>[] {
  return role
    .events()
    .filter((event): event is Extract<RoleEvent, { kind: "turn" }> => event.kind === "turn")
}

/** Settles the role's exit; the bounded wait fails the test instead of hanging. */
function exitOf(role: RoleProcess) {
  return within(role.exited, "exit", EXIT_WAIT_MS)
}

/** The exit status of a spawned process, as Node reports it. */
function childExit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
}

/** The launch record the stub writes when it starts. */
interface LaunchRecord {
  readonly argv: string[]
  readonly cwd: string
  readonly pid: number
  readonly env: Record<string, string>
}

async function launchRecord(path: string): Promise<LaunchRecord> {
  return JSON.parse(await readFile(path, "utf8"))
}

/** Starts a role whose start must be refused, returning the rejection message. */
async function startRejection(root: string, spec: RoleSpec): Promise<string> {
  const executable = await writeClaudeLauncher(root)
  const role = createRoleProcessFactory(() => stubFlags())(executable)
  return within(
    startRole(role, spec, NO_SIGNAL).then(
      () => "started",
      (error: unknown) => errorMessage(error),
    ),
    "refused start",
  )
}

/** Entries of a directory, or none when it does not exist. */
async function treeSnapshot(directory: string): Promise<string[]> {
  return (await unlessMissing(readdir(directory), [] as string[])).sort()
}

/** The exit code of a process the engine killed with SIGKILL. */
const SIGKILL_EXIT_CODE = 137

/** Start, send, interrupt and close are recorded; the events a real process streams are injected. */
class FakeRoleProcess implements RoleProcess {
  readonly exited: Promise<ExitEvent>
  readonly started: RoleSpec[] = []
  readonly sent: { admissionId: string; text: string }[] = []
  interruptCalls = 0
  closes = 0
  failStart: Error | undefined
  failClose: Error | undefined
  /** When set, the start settles only after this gate opens, so a test can act while the process starts. */
  startGate: Promise<void> | undefined
  /** When set, sends stall until their signal aborts, and an aborted send fails the process closed as the real write does. */
  stallSends?: boolean
  /** The signal of every send, oldest first. */
  readonly sendSignals: AbortSignal[] = []
  /** The exit code signalled but not yet recorded, while the process's stdout still drains. */
  private pendingExitCode: number | undefined
  sessionId = ""
  private readonly recorded: RoleEvent[] = []
  private closing = false
  /** Pending turn waits; each returns whether it has settled and so can leave the list. */
  private waiters: (() => boolean)[] = []
  private resolveExit: (event: ExitEvent) => void = () => undefined

  constructor() {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  start(spec: RoleSpec): Promise<void> {
    if (this.failStart !== undefined) {
      return Promise.reject(this.failStart)
    }
    return (this.startGate ?? Promise.resolve()).then(() => {
      this.sessionId = spec.sessionId
      this.started.push(spec)
    })
  }

  /**
   * Like the real process, a turn sent before its start spawned is refused. A stalled send settles only
   * when its signal aborts, as a stdin write held by a child that stopped reading does.
   */
  send(admissionId: string, text: string, signal: AbortSignal): Promise<void> {
    this.sendSignals.push(signal)
    if (this.started.length === 0) {
      return Promise.reject(new Error(asRefusal("role process has not been started")))
    }
    if (this.exiting()) {
      return Promise.reject(
        new Error(asRefusal(`role process ${this.sessionId} is no longer running`)),
      )
    }
    if (this.stallSends) {
      return untilAborted(new Promise<void>(() => undefined), signal).catch((error: unknown) => {
        // The real write given up while unconfirmed kills the group, so the process exits under the abort.
        this.exit(SIGKILL_EXIT_CODE)
        throw error
      })
    }
    this.sent.push({ admissionId, text })
    return Promise.resolve()
  }

  awaitTurn(admissionId: string, signal: AbortSignal): Promise<TurnEvent> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const found = this.recorded.find(
          (event): event is TurnEvent => event.kind === "turn" && event.admissionId === admissionId,
        )
        if (found !== undefined) {
          resolve(found)
        }
        return found !== undefined
      }
      if (check()) {
        return
      }
      this.waiters.push(check)
      signal.addEventListener("abort", () => reject(new Error("turn wait aborted")), { once: true })
    })
  }

  events(): readonly RoleEvent[] {
    return [...this.recorded]
  }

  /** Whether the exit is signalled, recorded or not, as the real process reports it. */
  exiting(): boolean {
    return this.pendingExitCode !== undefined || this.recorded.some((r) => r.kind === "exit")
  }

  /** Signals the exit without recording it, as the real process does while its stdout drains. */
  signalExit(code: number): void {
    this.pendingExitCode = code
  }

  /** Records a signalled exit, as the real process does once its stdout has drained. */
  finishExit(): void {
    const code = this.pendingExitCode
    this.pendingExitCode = undefined
    if (code !== undefined) {
      this.exit(code)
    }
  }

  interrupt(): Promise<void> {
    this.interruptCalls += 1
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.closes += 1
    if (this.failClose !== undefined) {
      return Promise.reject(this.failClose)
    }
    // Like the real process, a start that never spawned has no group to signal and emits no exit.
    if (this.started.length === 0) {
      return Promise.resolve()
    }
    this.closing = true
    this.exit(0)
    return Promise.resolve()
  }

  /** Records one streamed event and wakes every waiting turn. */
  emit(event: RoleEvent): void {
    this.recorded.push(event)
    this.waiters = this.waiters.filter((wake) => !wake())
  }

  /**
   * The process exits. As the real process does, a turn still pending is recorded failed and its wait
   * is lost, unless the engine was closing the process, which interrupts the turn instead.
   */
  exit(code: number): void {
    if (this.recorded.some((recorded) => recorded.kind === "exit")) {
      return
    }
    const pending = this.sent.find(
      ({ admissionId }) =>
        !this.recorded.some(
          (recorded) => recorded.kind === "turn" && recorded.admissionId === admissionId,
        ),
    )
    if (pending !== undefined && !this.closing) {
      this.emit({
        kind: "turn",
        admissionId: pending.admissionId,
        outcome: "failed",
        error: `role process exited with code ${code} before its turn result`,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        lostToExit: true,
      })
    }
    const event: ExitEvent = { kind: "exit", code, signal: null }
    this.emit(event)
    this.resolveExit(event)
  }
}

/** Longest the event-flood turn may take: its records are written and parsed before the process is killed. */

const FLOOD_TEST_TIMEOUT_MS = 60_000

/** Longest a close that must escalate to SIGKILL may take: its grace plus the TERMINATE grace. */

const ESCALATION_TEST_TIMEOUT_MS = 20_000

export {
  ABANDON_AFTER_MS,
  ABORT_AFTER_MS,
  CLOSE_GRACE_MS,
  COMPACT_PRE_TOKENS,
  childExit,
  closeStartedRoles,
  ESCALATION_TEST_TIMEOUT_MS,
  EXIT_WAIT_MS,
  exitOf,
  FakeRoleProcess,
  FLOOD_TEST_TIMEOUT_MS,
  type Harness,
  IDLE_GRACE_MS,
  INTERRUPT_GRACE_MS,
  type LaunchRecord,
  launchRecord,
  NO_SIGNAL,
  OCTAL_MODE_BITS,
  OTHER_SESSION_ID,
  PATH_VARIABLE,
  runTurn,
  SHORT_GRACE_MS,
  startedRoles,
  startRejection,
  startRole,
  startStub,
  treeSnapshot,
  turnEventsOf,
  undeliverableGroupSignal,
}
