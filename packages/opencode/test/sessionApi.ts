import type { TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

/**
 * A fake host session API bound to `directory`, for role tests. Every optional
 * host call resolves and the transcript is empty unless overridden; `remove`
 * rejects, so a role that deletes a finished session (rather than retaining
 * its transcript) fails the test. Callers supply `create` and `prompt`.
 */
export function retainingSessionApi(
  directory: string,
  overrides: Pick<SessionApi, "create" | "prompt"> & Partial<SessionApi>,
): SessionApi {
  return {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    get: ({ sessionID }) => Promise.resolve({ id: sessionID, directory, model: undefined }),
    move: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.reject(new Error("must retain transcripts")),
    wait: () => Promise.resolve(),
    context: () => Promise.resolve([]),
    synthetic: () => Promise.resolve(),
    update: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
    ...overrides,
  }
}

/** Append one prompt and its assistant `reply` (id `<prompt id>-reply`) to a fake transcript. */
export function recordTurn(
  turns: TranscriptMessage[],
  input: { id?: string; text: string },
  reply: string,
): void {
  turns.push(
    { id: input.id ?? "", type: "user", text: input.text },
    { id: `${input.id}-reply`, type: "assistant", text: reply, finish: "stop" },
  )
}
