/**
 * Session helpers for the commands a chat starts and the isolated factory roles.
 *
 * The chat-side contract of every makina command: planning uses the invoking
 * chat as its orchestrator, and the invoking session starts repairs and
 * implementation runs. The host drives every repair and task stage itself, in
 * role children of the invoking session pinned to a model override or the main
 * chat's selection.
 * Synthetic milestones do not wake the invoking chat's model, and completed children
 * retain their transcripts; the host-owned implement tool returns once the
 * background run is admitted, and the verified final report is later delivered
 * to the invoking conversation as a REPORT_FRAME relay prompt through
 * notifier().report.
 */

import { PARENT_ID_KEY, PROMPT_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { repositoryRoot } from "./gitRepository.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import type {
  ModelGrammar,
  RoleTaskRef,
  SessionInfo,
  SessionSpec,
  TranscriptMessage,
} from "./sessionShapes.ts"
import type { TokenTotals } from "./tokenUsage.ts"
import { TransientError } from "./transientError.ts"
import type { Gate, PermissionRule } from "./types.ts"

/** Host session capabilities used by commands and factory roles; no transport is assumed. */
interface SessionApi {
  /**
   * Create a session bound to `spec.directory` with its parent, rules and model. A host
   * without `move` must set `bindsCheckoutAtCreate`, so the create itself places the session.
   */
  create: (input: SessionSpec, options?: { signal?: AbortSignal }) => Promise<{ id: string }>
  /** Read the session facts core uses: its id, bound directory and model reference. */
  get: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<SessionInfo>
  /** The host's model grammar: local syntax checks for role and main-chat model references. */
  readonly modelGrammar: ModelGrammar
  /** Whether `create` binds the session to its directory, so no `move` is needed to place it. */
  readonly bindsCheckoutAtCreate?: boolean
  /** Keep task slugs and current stages visible in the host's subagent list. */
  update?: (
    input: { [SESSION_ID_FIELD]: string; title: string },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Linked children inherit the parent location; move them before admitting work. */
  move?: (
    input: { [SESSION_ID_FIELD]: string; directory: string; delivery?: "steer" | "queue" },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Adapter-provided capability; no host session API is assumed to have it. */
  environment?: (
    /**
     * `checkout` is the role's own checkout, the one part of the repository it may write; `checkoutOnly`
     * (see confinesToCheckout) confines its reads there too.
     */
    input: {
      [SESSION_ID_FIELD]: string
      variables: Record<string, string>
      checkout: string
      checkoutOnly?: boolean
      /** {@link SpawnOptions.stepLimit}; a host without a per-step hook does not enforce it. */
      stepLimit?: number
    },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Remove the adapter's variables only after the role has stopped. */
  clearEnvironment?: (input: { [SESSION_ID_FIELD]: string }) => Promise<void>
  /**
   * Delete a child role session whose setup failed (see discardFailedRoleSession);
   * finished roles are retained for inspection (see finishRoleSession).
   */
  remove: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<void>
  /** Admit a prompt; callers must wait separately for the assistant's completed turn. */
  prompt: (
    input: {
      [SESSION_ID_FIELD]: string
      text: string
      id?: string
      delivery?: "steer" | "queue"
    } & PromptAttachments,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Wait for the session's current turn to finish before extracting a reply. */
  wait: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Read conversation messages in chronological order for prompt-aligned extraction. */
  context: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => Promise<readonly TranscriptMessage[]>
  /**
   * Optional monotonic host-observed activity token or timestamp for an in-flight turn
   * (tool executions, hook activity, model steps or stream bytes), independent of finalized
   * transcript rows. An unavailable reading leaves observation to the transcript.
   */
  activity?: (
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ) => string | number | undefined | Promise<string | number | undefined>
  /** Adapter-observed admission evidence, never a model claim or a host session API method. */
  ownsCompactedTurn?: (input: { [SESSION_ID_FIELD]: string; [PROMPT_ID_KEY]: string }) => boolean
  /** Whether the admission hook observed another request than the queried prompt for this session. */
  foreignAdmission?: SessionApi["ownsCompactedTurn"]
  /**
   * The session a role spawned for the conversation `sessionId` is made a child of, and the one
   * told of that role's start, result and finish. A host that tells a conversation of every
   * child's completion, which wakes its model, names a model-silent session of the run here;
   * absent or undefined, the conversation itself is the parent.
   */
  roleParent?: (sessionId: string) => string | undefined
  /** Record a visible milestone without waking the invoking chat's model loop. */
  synthetic?: (
    input: {
      [SESSION_ID_FIELD]: string
      text: string
      description?: string
      metadata?: Record<string, string | number | boolean | null>
      delivery?: "steer" | "queue"
      resume?: boolean
    },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
  /** Stop timed-out execution while retaining its transcript for inspection. */
  interrupt?: (
    input: { [SESSION_ID_FIELD]: string; resume: boolean },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>
}

/** Host attachments core forwards from a command to the same host's prompt. */
type PromptAttachments = Partial<Readonly<Record<"files" | "skills" | "agents", readonly object[]>>>

/** One prompt admission's input. */
type PromptInput = Parameters<SessionApi["prompt"]>[0]

/** A slash-command invocation as core reads it: its session, delivery and prompt. */
type CommandRequest = Readonly<Pick<PromptInput, "sessionID" | "delivery">> & {
  readonly prompt: Readonly<Pick<PromptInput, "text">> & PromptAttachments
}

/** Explicit model, worktree location, and permissions for a host-created child role session. */
interface SpawnOptions {
  [PARENT_ID_KEY]: string
  title: string
  directory: string
  permissions: PermissionRule[]
  /**
   * Host model reference in the host's grammar (`SessionApi.modelGrammar`). Required: a model-less child
   * session is resolved by the host to an arbitrary catalog default the
   * caller never chose, so every spawn must carry an explicit model — the
   * role's configured override, or the invoking chat's selected model
   * including its variant (a role without an override).
   */
  model: string
  /** Optional user-facing startup notice; the host still supplies child and model metadata. */
  startedMessage?: string
  /** Configured gates; workers receive task gates only, while exempt architects receive all gates. */
  verification?: Gate[]
  /** Host-authorized architect exemption: raw shell and all configured gates remain available. */
  unrestrictedVerification?: boolean
  /**
   * Programs a checkout-only role's shell keeps (the plan's declared toolchains); absent keeps every
   * toolchain installed under the home directory.
   */
  toolchains?: readonly string[]
  /** Trees outside the checkout a checkout-only role reads but never writes. */
  readable?: readonly string[]
  /** The task the role works on, when its host drives the task's stages. */
  task?: RoleTaskRef
  /** Model steps one turn of this role may spend; absent leaves the turn unbounded in steps. */
  stepLimit?: number
  /** Cancels the spawn: once aborted, no host session is created for the role. */
  signal?: AbortSignal
}

/** Retry and delivery policy for a prompt; retries count attempts after the initial submission. */
interface PromptOptions {
  /** Forward original request attachments without changing their text offsets. */
  attachments?: PromptAttachments
  /** Transient (model/network) retries; these never consume the developer retry or merge budget. */
  retries: number
  /** Delay before the first retry; it doubles per retry up to `RETRY_BACKOFF_CEILING_MS`. */
  backoffMs: number
  /** Delivery stamped on the prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  /** Individual host requests and long-poll slices stay bounded, never the worker's execution. */
  requestTimeoutMs?: number
  /**
   * Maximum time without any observed transcript or host activity before wait raises a recoverable
   * {@link SessionStallError}; defaults to {@link DEFAULT_TURN_STALL_MS}.
   */
  stallTimeoutMs?: number
  /**
   * Explicit role-tool cancellation. A turn has no time bound: a role works until it reports, its signal stops it,
   * or its session fails, and a command of its that deadlocks is killed rather than waited on for good.
   */
  signal?: AbortSignal
  /** Receives the tokens each turn's new messages report, once per message even across retries. */
  onUsage?: (tokens: TokenTotals) => void
  /** Told the turn's elapsed time each {@link TURN_WAIT_TICK_MS} while it runs, so a long turn is never silent. */
  onWait?: (elapsedMs: number) => void
  /** The interval of those ticks and of the deadlock look that rides on them; defaults to {@link TURN_WAIT_TICK_MS}. */
  waitTickMs?: number
  /** Told each recovery step a turn takes (a retry, a quota wait, a compaction recovery), before it takes it. */
  onNotice?: (text: string) => void
}

/** Bound for one host session request (lookup, move, admission); it never bounds role work itself. */
const HOST_REQUEST_TIMEOUT_MS = 30_000
const HOST_REQUEST_TIMEOUT_MESSAGE = "host request timed out"
/** Message of every {@link SessionInterruptedError} raised for a cancelled turn. */
const TURN_INTERRUPTED_MESSAGE = "session turn interrupted"

/**
 * Bound one host request or long-poll slice (or a short composite of them),
 * clearing its timer on every outcome; never role work itself.
 */
async function boundedHostRequest<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message = HOST_REQUEST_TIMEOUT_MESSAGE,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  let abort: (() => void) | undefined
  try {
    if (signal?.aborted) {
      throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
    }
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE))
        controller.abort()
      }
      signal?.addEventListener("abort", abort, { once: true })
    })
    return await Promise.race([
      work(controller.signal),
      cancelled,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new TransientError(message))
          controller.abort()
        }, timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (abort) {
      signal?.removeEventListener("abort", abort)
    }
  }
}

/**
 * Read the raw session location, including folders that have not been
 * initialized with Git. The host lookup is bounded, so a hung request refuses
 * the command with a timeout instead of blocking it forever.
 * @throws {Error} When the lookup times out, is cancelled, or reports no directory.
 */
async function sessionLocation(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  signal?: AbortSignal,
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const info = await boundedHostRequest(
    (requestSignal) => api.get({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
    timeoutMs,
    "host session lookup timed out",
    signal,
  )
  if (!info.directory) {
    throw new Error("cannot determine the session's repository directory")
  }
  return info.directory
}

/**
 * Resolve supported host location shapes to a checkout root; missing metadata
 * refuses the command. `signal` (a tool call's cancellation) abandons the
 * bounded host lookup at once instead of waiting out its timeout.
 * @throws {Error} When the lookup fails, times out or is cancelled, or the location is not in Git.
 */
async function sessionCheckoutRoot(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  return repositoryRoot(await sessionLocation(api, sessionId, signal))
}

export type {
  CommandRequest,
  PromptAttachments,
  PromptInput,
  PromptOptions,
  SessionApi,
  SpawnOptions,
}
export {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MESSAGE,
  HOST_REQUEST_TIMEOUT_MS,
  sessionCheckoutRoot,
  sessionLocation,
  TURN_INTERRUPTED_MESSAGE,
}
