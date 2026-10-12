/** Child-session helpers for the factory: spawn, prompt, wait, extract. */

export interface WorkerSession {
  sessionID: string
}

export interface SessionApi {
  create(input?: Record<string, unknown>): Promise<{ id: string }>
  get(input: { sessionID: string }): Promise<Record<string, unknown>>
  remove(input: { sessionID: string }): Promise<void>
  prompt(input: Record<string, unknown>): Promise<unknown>
  wait(input: { sessionID: string }): Promise<unknown>
  context(input: { sessionID: string }): Promise<readonly unknown[]>
  update(input: Record<string, unknown>): Promise<void>
  synthetic?(input: Record<string, unknown>): Promise<unknown>
  switchAgent?(input: Record<string, unknown>): Promise<void>
}

/** Add a visible status message without starting another model turn when supported. */
export async function sendSessionNotice(
  api: Pick<SessionApi, "prompt" | "synthetic">,
  sessionID: string,
  text: string,
  delivery: "steer" | "queue" = "steer",
): Promise<void> {
  if (api.synthetic) {
    await api.synthetic({ sessionID, text })
    return
  }
  await api.prompt({ sessionID, text: `Makina status notice — no follow-up action is requested.\n\n${text}`, delivery })
}

export interface SessionTextEventSource {
  subscribe(options?: { signal?: AbortSignal }): AsyncIterable<unknown>
}

export class TransientError extends Error {}

/** Relay completed, user-visible worker text without exposing reasoning deltas. */
export function relaySessionText(
  events: SessionTextEventSource,
  sessionID: string,
  onText: (text: string) => void,
): () => void {
  const controller = new AbortController()
  const seen = new Set<string>()
  void (async () => {
    try {
      for await (const event of events.subscribe({ signal: controller.signal })) {
        if (controller.signal.aborted) break
        if (typeof event !== "object" || event === null) continue
        const value = event as { type?: unknown; data?: unknown }
        if (value.type !== "session.text.ended" || typeof value.data !== "object" || value.data === null) continue
        const data = value.data as { sessionID?: unknown; assistantMessageID?: unknown; text?: unknown }
        if (data.sessionID !== sessionID) continue
        const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
        if (messageID && seen.has(messageID)) continue
        if (messageID) seen.add(messageID)
        const text = typeof data.text === "string" ? data.text.trim() : ""
        if (text) onText(text)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[makina] worker progress stream failed", error)
    }
  })()
  return () => controller.abort()
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function extractAssistantText(messages: readonly unknown[]): { id: string; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      id?: string
      type?: string
      content?: Array<{ type?: string; text?: string }>
    }
    if (message?.type === "assistant" && message.id) {
      const text = (message.content ?? [])
        .filter((part) => part?.type === "text")
        .map((part) => part.text ?? "")
        .join("\n")
      return { id: message.id, text }
    }
  }
  return undefined
}

/** Parse a `provider/model` (optional `#variant`) id into a session Model.Ref. */
export function parseModelRef(model: string): { providerID: string; id: string; variant?: string } {
  const [providerID, rest] = model.split("/", 2)
  const [id, variant] = rest.split("#", 2)
  return variant ? { providerID, id, variant } : { providerID, id }
}

export interface SpawnOptions {
  parentID: string
  title: string
  directory: string
  agent: string
  permissions: Array<{ action: string; resource: string; effect: string }>
  /** `provider/model` id (optional `#variant`); omitted → inherit the default. */
  model?: string
}

export async function spawnSession(api: SessionApi, options: SpawnOptions): Promise<string> {
  const session = await api.create({
    parentID: options.parentID,
    title: options.title,
    agent: options.agent,
    location: { directory: options.directory },
    permissions: options.permissions,
    ...(options.model ? { model: parseModelRef(options.model) } : {}),
  })
  return session.id
}

export interface PromptOptions {
  /** Transient (model/network) retries; these do not consume gate/review caps. */
  retries: number
  backoffMs: number
}

/**
 * Submit a prompt to a session, wait for the turn to end, and return the last
 * assistant text. Model/network failures retry with doubling backoff.
 */
export async function promptAndExtract(api: SessionApi, sessionID: string, text: string, options: PromptOptions): Promise<string> {
  let lastError: unknown
  for (let attempt = 0; attempt <= options.retries; attempt++) {
    if (attempt > 0) await sleep(options.backoffMs * 2 ** (attempt - 1))
    try {
      await api.prompt({ sessionID, text })
      await api.wait({ sessionID })
      const messages = await api.context({ sessionID })
      const last = extractAssistantText(messages)
      if (!last) throw new TransientError("session produced no assistant reply")
      return last.text
    } catch (error) {
      lastError = error
    }
  }
  throw new TransientError(`session failed after ${options.retries} transient retries: ${String(lastError)}`)
}

/** Continue an existing session, or report that it is gone (caller spawns fresh). */
export async function sessionAlive(api: SessionApi, sessionID: string | undefined): Promise<boolean> {
  if (!sessionID) return false
  try {
    await api.get({ sessionID })
    return true
  } catch {
    return false
  }
}
