/**
 * The role process fake of the Claude Code session API suites: start, send, interrupt and close are
 * recorded, and the events a real process would stream are injected with `emit` and `exit`.
 */

import type { RoleEvent, RoleProcess, RoleSpec } from "../src/claude/roleContract.ts"

type ExitEvent = Extract<RoleEvent, { kind: "exit" }>
type TurnEvent = Extract<RoleEvent, { kind: "turn" }>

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

  send(admissionId: string, text: string): Promise<void> {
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

  interrupt(): Promise<void> {
    this.interruptCalls += 1
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.closes += 1
    if (this.failClose !== undefined) {
      return Promise.reject(this.failClose)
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

export { type ExitEvent, FakeRoleProcess, type TurnEvent }
