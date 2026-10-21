import type { SessionApi } from "../src/sessions.ts"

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
    get: () => Promise.resolve({ location: { directory } }),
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
  turns: unknown[],
  input: { id?: string; text: string },
  reply: string,
): void {
  turns.push(
    { id: input.id, type: "user", content: [{ type: "text", text: input.text }] },
    { id: `${input.id}-reply`, type: "assistant", content: [{ type: "text", text: reply }] },
  )
}
