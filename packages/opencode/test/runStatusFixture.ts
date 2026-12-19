import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { OpenCodeSessionApi } from "../src/locationAnchor.ts"

/** A host whose held turns reach the hold once admitted and keep executing until interrupted. */
export function statusHost(stalled?: Promise<void>) {
  const calls: string[] = []
  const created: Record<string, unknown>[] = []
  const updates: string[] = []
  const titles = new Map<string, string>()
  const notes: { [SESSION_ID_FIELD]: string; text: string }[] = []
  const engagements = new Map<string, () => void>()
  const endings = new Map<string, () => void>()
  const api = {
    get: () =>
      Promise.resolve({
        directory: "/repo/invoking",
        model: { [PROVIDER_ID_KEY]: "test", id: "chosen" },
      }),
    create: (input: Record<string, unknown>) => {
      created.push(input)
      const id = `held-${created.length}`
      titles.set(id, String(input.title))
      return Promise.resolve({ id })
    },
    prompt: (input: { [SESSION_ID_FIELD]: string; text: string }) => {
      calls.push(`prompt ${input.sessionID} ${input.text.split("\n")[0]}`)
      queueMicrotask(() => engagements.get(input.sessionID)?.())
      return Promise.resolve({})
    },
    wait: (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) =>
      new Promise<void>((resolve) => {
        endings.set(input.sessionID, resolve)
        options?.signal?.addEventListener("abort", () => resolve(), { once: true })
      }),
    update: (input: { [SESSION_ID_FIELD]: string; title: string }) => {
      updates.push(input.title)
      titles.set(input.sessionID, input.title)
      return stalled ?? Promise.resolve({})
    },
    synthetic: (input: { [SESSION_ID_FIELD]: string; text: string }) => {
      notes.push({ [SESSION_ID_FIELD]: input.sessionID, text: input.text })
      return Promise.resolve({})
    },
    interrupt: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`interrupt ${input.sessionID}`)
      endings.get(input.sessionID)?.()
      return Promise.resolve()
    },
    remove: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`remove ${input.sessionID}`)
      return Promise.resolve()
    },
    holdExecution: (input: { [SESSION_ID_FIELD]: string }) => {
      const engaged = Promise.withResolvers<void>()
      engagements.set(input.sessionID, engaged.resolve)
      return { engaged: engaged.promise, release: () => calls.push(`release ${input.sessionID}`) }
    },
  } as unknown as OpenCodeSessionApi
  return { api, calls, created, titles, notes, updates }
}
