import type { SessionInfo, TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

export const conversation = (messages: [string, string][]): TranscriptMessage[] =>
  messages.map(([type, text], index) => ({
    type,
    id: `msg-${index}`,
    text,
  })) as TranscriptMessage[]

/** Simulates the invoking session: every prompt lands as a user message,
 *  gets its reply, and a user interjection with its own reply follows. */
export class Fake implements SessionApi {
  readonly modelGrammar = OPENCODE_MODEL_GRAMMAR
  turns: [string, string][] = []
  prompts: Record<string, unknown>[] = []
  failNext = 0

  create(): Promise<{ id: string }> {
    return Promise.reject(new Error("unexpected create"))
  }

  remove(): Promise<void> {
    return Promise.reject(new Error("unexpected remove"))
  }

  get(): Promise<SessionInfo> {
    return Promise.resolve({ id: "parent", directory: undefined, model: undefined })
  }

  prompt(input: Record<string, unknown>): Promise<unknown> {
    this.prompts.push(input)
    if (this.failNext > 0) {
      this.failNext -= 1
      return Promise.reject(new Error("model hiccup"))
    }
    this.turns.push(["user", String(input.text ?? "")])
    this.turns.push(["assistant", `reply to: ${String(input.text ?? "")}`])
    this.turns.push(["user", "hey, an interjection"])
    this.turns.push(["assistant", "Noted."])
    return Promise.resolve({})
  }

  wait(): Promise<unknown> {
    return Promise.resolve(undefined)
  }

  context(): Promise<readonly TranscriptMessage[]> {
    return Promise.resolve(conversation(this.turns))
  }
}
