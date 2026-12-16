/** Model-silent session notices, final-report relay, role milestones, activity warnings and heartbeats. */

import { CHILD_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { journalEvent } from "./journal.ts"
import { describeHostError } from "./sessionFailure.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type PromptInput,
  type SessionApi,
} from "./sessions.ts"

/** Frame stamped on final reports the invoking agent relays to the user. */
const REPORT_FRAME =
  "[makina final report — relay the report below to the user. Nothing further is requested: do not research, implement, or write anything in response.]"

/** Frame stamped on command notices that are displayed without requesting model work. */
const NOTICE_FRAME = "[makina notice — informational only; no action is requested.]"

/** Frame stamped on role progress milestones published into the invoking turn. */
const ACTIVITY_FRAME = "[makina activity — informational only; the host owns execution]"

/** Which frame a delivered message carries: a final report, a command notice or a role milestone. */
type FramedKind = "report" | "notice" | "activity"

/** Each frame with the exact separator its sender writes between the frame and the body. */
const FRAME_PREFIXES: readonly (readonly [FramedKind, string])[] = [
  ["report", `${REPORT_FRAME}\n\n`],
  ["notice", `${NOTICE_FRAME}\n`],
  ["activity", `${ACTIVITY_FRAME}\n`],
]

/** The frame a delivered message starts with, or undefined for a message without one. */
function framedKind(text: string): FramedKind | undefined {
  return FRAME_PREFIXES.find(([, prefix]) => text.startsWith(prefix))?.[0]
}

/** The body of a framed message, exactly as its sender passed it; a message without a frame is returned unchanged. */
function unframed(text: string): string {
  const prefix = FRAME_PREFIXES.find(([, candidate]) => text.startsWith(candidate))?.[1] ?? ""
  return text.slice(prefix.length)
}

/** One framed, model-silent message for a session. */
interface SyntheticNotice {
  sessionId: string
  frame: string
  text: string
  metadata: Record<string, string | number | boolean | null>
}

/**
 * Publish one framed synthetic message without waking the model, bounded as a
 * single host request. Clients display the description, not the model-facing
 * framed text; `resume: false` prevents an idle wakeup (not later queue
 * draining), and `steer` batches messages into the current turn.
 */
function sendSyntheticNotice(
  synthetic: NonNullable<SessionApi["synthetic"]>,
  notice: SyntheticNotice,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  const { sessionId, frame, text, metadata } = notice
  journalEvent("notice", { sessionId, frame, text, metadata })
  return boundedHostRequest(
    (signal) =>
      synthetic(
        {
          [SESSION_ID_FIELD]: sessionId,
          text: `${frame}\n${text}`,
          description: text,
          metadata: { source: "makina", ...metadata },
          delivery: "steer",
          resume: false,
        },
        { signal },
      ),
    timeoutMs,
    undefined,
    abortSignal,
  )
}

/** Final-report and notice delivery through the invoking agent without starting another unit of work. */
interface Notifier {
  /** Deliver a final report through the invoking agent, framed relay-only. */
  report: (text: string, delivery?: "steer" | "queue") => Promise<void>
  /**
   * Display a command notice (usage, refusal, acknowledgement) without spending
   * a model turn when the host supports synthetic messages; otherwise fall back
   * to a framed relay prompt so the notice is never lost.
   */
  notice: (text: string, signal?: AbortSignal) => Promise<void>
  /** Display a milestone of background work as a notice marked {@link PROGRESS_METADATA_KEY}, which a host keeps in its conversation, not only as a transient toast. */
  progress: (text: string) => Promise<void>
  /** Display background work's final outcome as a notice marked {@link OUTCOME_METADATA_KEY}, for a host that keeps plain notices out of its conversation. */
  outcome: (text: string) => Promise<void>
}

/** The notice metadata key that marks a notice as the final outcome of background work. */
const OUTCOME_METADATA_KEY = "outcome"

/** The notice metadata key that marks a notice as a progress milestone of background work, kept in the conversation. */
const PROGRESS_METADATA_KEY = "progress"

/** Bind framed report delivery to one session; delivery defaults to steering its conversation. */
function notifier(
  api: Pick<SessionApi, "prompt" | "synthetic">,
  sessionId: string,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
  parent?: AbortSignal,
): Notifier {
  const report = (text: string, delivery: PromptInput["delivery"] = "steer", signal = parent) =>
    admitSessionPrompt(
      api,
      { [SESSION_ID_FIELD]: sessionId, text: `${REPORT_FRAME}\n\n${text}`, delivery },
      timeoutMs,
      signal,
    )
  const notice = async (
    text: string,
    metadata: SyntheticNotice["metadata"],
    signal = parent,
  ): Promise<void> => {
    const synthetic = api.synthetic?.bind(api)
    if (!synthetic) {
      await report(text, undefined, signal)
      return
    }
    await sendSyntheticNotice(
      synthetic,
      { sessionId, frame: NOTICE_FRAME, text, metadata },
      timeoutMs,
      signal,
    )
  }
  return {
    report,
    notice: (text, signal) => notice(text, {}, signal),
    progress: (text) => notice(text, { [PROGRESS_METADATA_KEY]: true }),
    outcome: (text) => notice(text, { [OUTCOME_METADATA_KEY]: true }),
  }
}

/** Bound prompt admission without waiting for the model or its long-running tools to finish. */
async function admitSessionPrompt(
  api: Pick<SessionApi, "prompt">,
  input: PromptInput,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
  abortSignal?: AbortSignal,
): Promise<void> {
  journalEvent("message", { input })
  await boundedHostRequest(
    (signal) => api.prompt(input, { signal }),
    timeoutMs,
    undefined,
    abortSignal,
  )
}

const MAX_ACTIVITY_WARNINGS = 5
const activityWarnings = new WeakMap<SessionApi, Map<string, Set<string>>>()

/** Consume bounded, deduplicated delivery diagnostics without changing execution outcomes. */
function takeActivityWarnings(api: SessionApi, parentId: string): string[] {
  const sessions = activityWarnings.get(api)
  const warnings = [...(sessions?.get(parentId) ?? [])]
  sessions?.delete(parentId)
  return warnings
}

function recordActivityWarning(api: SessionApi, parentId: string, error: unknown): void {
  const sessions = activityWarnings.get(api) ?? new Map<string, Set<string>>()
  const warnings = sessions.get(parentId) ?? new Set<string>()
  if (warnings.size < MAX_ACTIVITY_WARNINGS) {
    warnings.add(describeHostError(error))
  }
  sessions.set(parentId, warnings)
  activityWarnings.set(api, sessions)
}

/** Publish visible progress into the existing turn, never as separate queued model turns. */
async function roleMilestone(
  api: SessionApi,
  parent: string | { id: string; signal?: AbortSignal },
  text: string,
  metadata: SyntheticNotice["metadata"] = {},
): Promise<void> {
  const synthetic = api.synthetic?.bind(api)
  if (!synthetic) {
    return
  }
  let parentId: string
  let signal: AbortSignal | undefined
  if (typeof parent === "string") {
    parentId = parent
  } else {
    ;({ id: parentId, signal } = parent)
  }
  // What one role session did belongs with the role's own parent, not the conversation's model.
  let sessionId = parentId
  if (metadata[CHILD_SESSION_ID_KEY] !== undefined) {
    sessionId = api.roleParent?.(parentId) ?? parentId
  }
  try {
    const notice = { sessionId, frame: ACTIVITY_FRAME, text, metadata }
    await sendSyntheticNotice(synthetic, notice, HOST_REQUEST_TIMEOUT_MS, signal)
  } catch (error) {
    if (!signal?.aborted) {
      recordActivityWarning(api, parentId, error)
    }
  }
}

const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const ACTIVITY_HEARTBEAT_MINUTES = 10
const ACTIVITY_HEARTBEAT_MS =
  ACTIVITY_HEARTBEAT_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
/** Host progress for the tool call an activity belongs to. */
type ProgressUpdate = (update: Record<string, unknown>) => Promise<void>
/**
 * Keep a long host-owned tool call observable. Progress is reported
 * immediately; with `notify`, a visible milestone follows at each interval tick.
 * Location liveness needs no help here: a running tool call is execution, which
 * keeps its host location loaded.
 */
function startActivityHeartbeat(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: {
    intervalMs?: number
    progress?: ProgressUpdate
    notify?: boolean
  } = {},
): () => void {
  let stopped = false
  let reporting = false
  const progress = (): void => {
    options.progress?.({ status: "running", detail: text }).catch(() => undefined)
  }
  const tick = (): void => {
    if (stopped) {
      return
    }
    progress()
    if (!options.notify || reporting) {
      return
    }
    reporting = true
    roleMilestone(api, sessionId, text, { action: "activity-heartbeat" })
      .catch(() => undefined)
      .finally(() => {
        reporting = false
      })
  }
  progress()
  const timer = setInterval(tick, options.intervalMs ?? ACTIVITY_HEARTBEAT_MS)
  timer.unref?.()
  return () => {
    if (stopped) {
      return
    }
    stopped = true
    clearInterval(timer)
  }
}

/**
 * The API a planning role is driven through: its results return through the planning tool the
 * main chat is running, so a synthetic input queued to that chat would break its loop.
 */
function planningRoleApi(api: SessionApi, chatId: string): SessionApi {
  const scoped = new Proxy(api, {
    get(target, key) {
      if (key === "synthetic") {
        return (
          input: Parameters<NonNullable<SessionApi["synthetic"]>>[0],
          options?: { signal?: AbortSignal },
        ) => {
          if (input.sessionID === chatId) {
            return Promise.resolve()
          }
          return target.synthetic?.(input, options) ?? Promise.resolve()
        }
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  })
  const warnings = activityWarnings.get(api) ?? new Map<string, Set<string>>()
  activityWarnings.set(api, warnings)
  activityWarnings.set(scoped, warnings)
  return scoped
}

export type { FramedKind, Notifier, ProgressUpdate }
export {
  admitSessionPrompt,
  framedKind,
  NOTICE_FRAME,
  notifier,
  OUTCOME_METADATA_KEY,
  PROGRESS_METADATA_KEY,
  planningRoleApi,
  REPORT_FRAME,
  roleMilestone,
  startActivityHeartbeat,
  takeActivityWarnings,
  unframed,
}
