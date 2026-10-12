/** Child-session helpers for the factory: spawn, prompt, wait, extract, notify. */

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

/**
 * The chat-side contract of every makina command: at most two messages ever
 * reach the invoking session — a framed status note when the work starts and
 * a framed report when it ends. Everything in between lives in the server log
 * and the checkpoint files the TUI dashboard reads.
 *
 * The framing is load-bearing. Hosts drain synthetic inbox items into model
 * turns, so an injected note reads like a task assignment and the invoking
 * agent starts doing the child sessions' work itself — researching the
 * objective, drafting the plan, even editing a repository the child sessions
 * alone are allowed to touch. The frame forbids that, keeping the woken turn
 * a cheap relay.
 */

/** Frame stamped on one-way status notes. */
export const NOTE_FRAME =
  "[makina status notice — no action is requested. The makina child sessions do all the work; do not research, draft, implement, or write anything in response. The user already sees this notice; reply with nothing or at most one line.]"

/** Frame stamped on final reports the invoking agent relays to the user. */
export const REPORT_FRAME =
  "[makina final report — relay the report below to the user. Nothing further is requested: do not research, implement, or write anything in response.]"

export interface Notifier {
  /**
   * One-way status line into the invoking chat: framed synthetic message,
   * logged, fire-and-forget. Hosts without a synthetic API get the log line
   * only — a note is never worth waking a model turn through a prompt.
   */
  note(text: string): void
  /** Deliver a final report through the invoking agent, framed relay-only. */
  report(text: string, delivery?: "steer" | "queue"): Promise<void>
}

export function notifier(
  api: Pick<SessionApi, "prompt" | "synthetic">,
  sessionID: string,
  log: (message: string) => void,
): Notifier {
  return {
    note: (text) => {
      if (api.synthetic) void api.synthetic({ sessionID, text: `${NOTE_FRAME}\n\n${text}` }).catch(() => {})
      log(text)
    },
    report: async (text, delivery = "steer") => {
      await api.prompt({ sessionID, text: `${REPORT_FRAME}\n\n${text}`, delivery })
    },
  }
}

export class TransientError extends Error {}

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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))