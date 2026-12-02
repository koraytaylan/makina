import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import type { FactoryActivity } from "@makina/core/progress.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import type { TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { architectScopeDeps } from "@makina/core/test/planFixture.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import { retainingSessionApi } from "./sessionApi.ts"

export const scratch = scratchDirectories("makina-factory-context-")

/** Units of work in each test activity snapshot. */
export const ACTIVITY_UNITS = 3

/** A label large enough that its atomic write finishes well after a small one issued later. */
export const LARGE_LABEL_CHARACTERS = 8_000_000

export function activitySnapshot(label: string, completed: number): FactoryActivity {
  return {
    stage: "review",
    label,
    completed,
    total: ACTIVITY_UNITS,
    startedAt: 1,
    updatedAt: completed,
    lastProgressAt: completed,
  }
}

/** A session API whose single conversation answers each prompt with the next scripted reply. */
export function scriptedReplies(replies: string[], prompts: string[]): SessionApi {
  const turns: TranscriptMessage[] = []
  return {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: () => Promise.resolve({ id: "reviewer" }),
    get: ({ sessionID }) =>
      Promise.resolve({ id: sessionID, directory: undefined, model: undefined }),
    remove: () => Promise.resolve(),
    prompt: (input) => {
      prompts.push(input.text)
      turns.push({ id: input.id ?? "", type: "user", text: input.text })
      const reply = replies.shift()
      if (reply === undefined) {
        return Promise.reject(new SessionNoReplyError("no scripted reply"))
      }
      turns.push({ id: `${input.id}-reply`, type: "assistant", text: reply, finish: "stop" })
      return Promise.resolve({ id: input.id })
    },
    wait: () => Promise.resolve(),
    context: () => Promise.resolve(turns),
  }
}

/** Parse a reply of the form `VERDICT <word>`; anything else is malformed. */
export function parseWord(text: string): string | null {
  if (text.startsWith("VERDICT ")) {
    return text.slice("VERDICT ".length)
  }
  return null
}

/** A lone UTF-16 surrogate: a high half not followed by a low half, or a low half not preceded by a high half. */
export const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u

/** A tracked-session dependency whose host interrupt confirms or rejects every finish. */
export function finishDeps(confirm: boolean) {
  const untracked: string[] = []
  const api = {
    interrupt: () => {
      if (confirm) {
        return Promise.resolve({})
      }
      return Promise.reject(new Error("host interrupt rejected"))
    },
  } as unknown as SessionApi
  return { untracked, deps: { api, untrackSession: (id: string) => untracked.push(id) } }
}

/** A session host that records spawns and interrupts in one ordered event list. */
export function scopeApi(directory: string, events: string[]): SessionApi {
  let spawned = 0
  return retainingSessionApi(directory, {
    create: () => {
      spawned += 1
      events.push(`spawn ${spawned}`)
      return Promise.resolve({ id: `architect-${spawned}` })
    },
    prompt: () => Promise.reject(new Error("the scope's turn is caller-supplied")),
    interrupt: (input) => {
      events.push(`finish ${input.sessionID}`)
      return Promise.resolve({})
    },
  })
}

/** Run-scoped dependencies for an architect scope in a fresh, marker-free plan root. */
export async function scopeDeps(events: string[], logs: string[], signal?: AbortSignal) {
  const root = await scratch()
  const deps = architectScopeDeps({
    api: scopeApi(root, events),
    root,
    slug: "01-scope",
    relPath: "docs/plans/01-scope",
    logs,
    signal,
  })
  return { root, deps }
}

/** Scope options whose turn replays `outcomes` in order and records every hook in `events`. */
export function scriptedScope(root: string, events: string[], outcomes: unknown[]) {
  return {
    signal: undefined as AbortSignal | undefined,
    title: "Architect: scope",
    directory: root,
    permissions: implementingArchitectRules(),
    model: "provider/architect",
    turn: (sessionId: string) => {
      events.push(`turn ${sessionId}`)
      const outcome = outcomes.shift()
      if (outcome instanceof Error) {
        return Promise.reject(outcome)
      }
      return Promise.resolve(String(outcome))
    },
    onSuccess: (value: string) => {
      events.push(`judge ${value}`)
      return Promise.resolve(value.toUpperCase())
    },
    restartable: (error: unknown) => error instanceof SessionNoReplyError,
    restartLog: (_error: unknown, attempt: number) => `restart ${attempt + 1}`,
    beforeRestart: () => {
      events.push("before restart")
      return Promise.resolve()
    },
  }
}
