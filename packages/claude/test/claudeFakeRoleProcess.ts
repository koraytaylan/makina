/**
 * A fake role process for the session API and supervisor suites: it records starts, sends and interrupts, and injects the events a real process streams.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import type { ExitEvent, RoleEvent, RoleProcess, RoleSpec, TurnEvent } from "../src/roleContract.ts"
import { untilAborted } from "../src/roleSessionWrites.ts"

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
  private readonly resolveExit: (event: ExitEvent) => void

  constructor() {
    const { promise, resolve } = Promise.withResolvers<ExitEvent>()
    this.exited = promise
    this.resolveExit = resolve
  }

  /** Like the real process, a start whose signal is aborted, or aborts while it waits, rejects with the abort's reason. */
  start(spec: RoleSpec, signal?: AbortSignal): Promise<void> {
    if (this.failStart !== undefined) {
      return Promise.reject(this.failStart)
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason)
    }
    // Like the real process, the session id is set when the process spawns, before its handshake settles.
    this.sessionId = spec.sessionId
    const gate = this.startGate ?? Promise.resolve()
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    return Promise.race([gate, aborted]).then(() => {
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

  /** Like the real process, an interrupt of a process whose start has not spawned it is refused. */
  interrupt(): Promise<void> {
    this.interruptCalls += 1
    if (this.started.length === 0) {
      return Promise.reject(new Error(asRefusal("role process has not been started")))
    }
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

export { FakeRoleProcess }
