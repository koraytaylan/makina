import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { pathPresent } from "../src/fsPath.ts"
import { GATE_CORRECTION_LEAD, REVIEW_CORRECTION_LEAD } from "../src/prompts.ts"
import { executeTaskAction } from "../src/taskAction.ts"
import { completeReport, failedReport } from "./developerReport.ts"
import { FakeApiCore } from "./factoryE2eFakeApiCore.ts"
import {
  E2E_TURN_USAGE,
  type FakeSession,
  type Kind,
  type ScriptHandler,
} from "./factoryE2eFakeSession.ts"
import { REQUIRED_DELEGATE, TASK_HEADING_PATTERN } from "./factoryE2eFixtures.ts"
import { integrationDispatch, orchestratorDispatch } from "./factoryE2eScripts.ts"
import { runTaskModel } from "./taskModel.ts"

/** Scripted `SessionApi` with prompt dispatch: the answers a fake conversation gives. */
export class FakeApi extends FakeApiCore {
  private failureDelegate(
    prompt: string,
  ): { kind: Kind; handler: ScriptHandler | undefined } | undefined {
    if (prompt.startsWith("Host verification of your implementation failed")) {
      return {
        kind: "diagnose",
        handler:
          this.script.diagnose ??
          (() =>
            failedReport(
              "Host verification exposed an unresolved defect",
              ["Implemented the approved packet and ran its proof"],
              ["The host check failed; see the supplied host output"],
            )),
      }
    }
    if (
      prompt.startsWith("You are the task architect taking over implementation") ||
      prompt.startsWith("You are the assigned implementation architect")
    ) {
      return { kind: "takeover", handler: this.script.takeover }
    }
    return undefined
  }

  private dispatch(
    session: FakeSession,
    prompt: string,
  ): { kind: Kind; handler: ScriptHandler | undefined } {
    const failureDelegate = this.failureDelegate(prompt)
    if (failureDelegate) {
      return failureDelegate
    }
    // A gate correction continues the implementer's own conversation, whichever role owns it.
    if (prompt.startsWith(GATE_CORRECTION_LEAD) || prompt.includes(REVIEW_CORRECTION_LEAD)) {
      if (session.lastKind === "takeover") {
        return { kind: "takeover", handler: this.script.takeover }
      }
      return { kind: "develop", handler: this.script.develop }
    }
    const taskDispatch = orchestratorDispatch(this.script, prompt)
    if (taskDispatch) {
      return taskDispatch
    }
    if (prompt.startsWith("You are a read-only task architect")) {
      return { kind: "architect", handler: this.script.architect }
    }
    const reviewDispatch = integrationDispatch(this.script, prompt, session.lastKind)
    if (reviewDispatch) {
      return reviewDispatch
    }
    if (prompt.includes("Resolve the conflict markers")) {
      return { kind: "resolve", handler: this.script.resolve }
    }
    if (
      prompt.includes("factory review stage") ||
      prompt.includes("You are the factory reviewer")
    ) {
      return { kind: "review", handler: this.script.review }
    }
    if (
      prompt.includes("You are the factory developer") ||
      prompt.includes("The prior attempt did not pass") ||
      prompt.startsWith("Files to commit (fix these findings):")
    ) {
      return { kind: "develop", handler: this.script.develop }
    }
    return { kind: "develop", handler: undefined }
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(String(input.sessionID))
    if (!session) {
      throw new Error(`prompt to unknown session: ${String(input.sessionID)}`)
    }
    const text = String(input.text ?? "")
    if (text.startsWith("You are the task orchestrator") || text.startsWith("Your task is still")) {
      return this.admitTaskActor(session, text)
    }
    session.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentSessions = Math.max(
      this.maxConcurrentSessions,
      [...this.sessions.values()].filter((s) => s.inFlight > 0).length,
    )
    try {
      if (
        text.startsWith("Task orchestration finished") &&
        !(await pathPresent(session.directory))
      ) {
        throw new Error("cannot report from a deleted checkout")
      }
      this.prompts.push(text)
      session.prompts.push(text)
      session.turns.push({ role: "user", text })
      const { kind, handler } = this.dispatch(session, text)
      const task = TASK_HEADING_PATTERN.exec(text)?.[1] ?? session.lastTask
      if (!text.startsWith("Your reply was not a valid verdict")) {
        session.lastKind = kind
        session.lastTask = task
      }
      const key = `${kind}:${task}`
      const ordinal = (this.counts.get(key) ?? 0) + 1
      this.counts.set(key, ordinal)
      const answer = (await handler?.({ kind, prompt: text, task, ordinal })) ?? "OK"
      let reply: string
      if (
        (kind === "develop" || kind === "takeover" || kind === "resolve") &&
        !answer.trim().startsWith("{") &&
        !answer.trim().startsWith("```")
      ) {
        reply = completeReport(answer)
      } else {
        reply = answer
      }
      session.turns.push({ role: "assistant", text: reply })
      return {}
    } finally {
      session.inFlight -= 1
    }
  }

  private admitTaskActor(session: FakeSession, text: string): Promise<unknown> {
    this.prompts.push(text)
    session.prompts.push(text)
    session.turns.push({ role: "user", text })
    session.inFlight += 1
    session.actorSignal = new AbortController()
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentTaskActors = Math.max(
      this.maxConcurrentTaskActors,
      [...this.sessions.values()].filter((record) => record.actorSignal && record.inFlight > 0)
        .length,
    )
    session.actorTurn = this.answerTaskActor(session, text).finally(() => {
      session.inFlight -= 1
    })
    return Promise.resolve({})
  }

  private async answerTaskActor(session: FakeSession, text: string): Promise<void> {
    const reply = await runTaskModel({
      sessionId: session.id,
      prompt: text,
      signal: session.actorSignal?.signal ?? new AbortController().signal,
      decide: (packet) => this.actorDecision(session, packet),
      invoke: (id, input, signal) =>
        this.taskToolOwner.run(id, () => executeTaskAction(id, input, signal)),
      observe: (_action, stage) =>
        this.taskToolCalls.push({ owner: session.id, stage, active: session.inFlight > 0 }),
    })
    session.turns.push({ role: "assistant", text: reply })
  }

  private actorDecision(session: FakeSession, packet: string): Promise<string> | string {
    const task = TASK_HEADING_PATTERN.exec(packet)?.[1] ?? session.lastTask
    const key = `orchestrate:${task}`
    const ordinal = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, ordinal)
    if (packet.includes("Architect guidance:")) {
      this.prompts.push(packet)
    }
    return (
      this.script.orchestrate?.({ kind: "orchestrate", prompt: packet, task, ordinal }) ??
      JSON.stringify({
        role: REQUIRED_DELEGATE.exec(packet)?.[1] ?? "developer",
        instructions: "Follow the approved packet and report actual proof output.",
      })
    )
  }

  wait(input: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    if (this.taskToolOwner.getStore() === input.sessionID) {
      return Promise.reject(
        new Error("task tool attempted to wait on its own running orchestrator"),
      )
    }
    return this.sessions.get(input.sessionID)?.actorTurn ?? Promise.resolve(undefined)
  }

  context(input: { [SESSION_ID_FIELD]: string }): Promise<readonly unknown[]> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      // A deleted session reports the host's not-found diagnostic, like get().
      return Promise.reject(new Error(`Session.NotFoundError: ${input.sessionID} was deleted`))
    }
    return Promise.resolve(
      session.turns.map((turn, index) => {
        let choice: Partial<{
          tokens: {
            input: number
            output: number
            reasoning: number
            cache: { read: number; write: number }
          }
        }>
        if (turn.role === "assistant") {
          choice = { tokens: E2E_TURN_USAGE }
        } else {
          choice = {}
        }
        return {
          type: turn.role,
          id: `msg-${index}`,
          content: [{ type: "text", text: turn.text }],
          ...choice,
        }
      }),
    )
  }
}
