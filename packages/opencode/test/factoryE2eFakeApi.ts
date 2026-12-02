import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { GATE_CORRECTION_LEAD, REVIEW_CORRECTION_LEAD } from "@makina/core/prompts.ts"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import { FakeApiCore } from "./factoryE2eFakeApiCore.ts"
import {
  E2E_TURN_USAGE,
  type FakeSession,
  type Kind,
  type ScriptHandler,
} from "./factoryE2eFakeSession.ts"
import { TASK_HEADING_PATTERN } from "./factoryE2eFixtures.ts"
import { integrationDispatch } from "./factoryE2eScripts.ts"

/** Scripted `SessionApi` with prompt dispatch: the answers a fake conversation gives. */
const settledWait = (_input: { [SESSION_ID_FIELD]: string }): Promise<unknown> =>
  Promise.resolve(undefined)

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
    session.inFlight += 1
    this.maxInFlight = Math.max(this.maxInFlight, session.inFlight)
    this.maxConcurrentSessions = Math.max(
      this.maxConcurrentSessions,
      [...this.sessions.values()].filter((s) => s.inFlight > 0).length,
    )
    try {
      this.prompts.push(text)
      session.prompts.push(text)
      session.turns.push({ role: "user", text })
      const { kind, handler } = this.dispatch(session, text)
      const task = TASK_HEADING_PATTERN.exec(text)?.groups?.task ?? session.lastTask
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

  wait = settledWait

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
