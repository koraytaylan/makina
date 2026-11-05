/**
 * Pure wire contract between the Claude Code mod and the MCP engine's bridge
 * queue: types, named caps and refusal reasons. Its one import is the pure
 * `printableExcerpt` text helper from `excerpt.ts`, so the mod can still load this
 * module inside Claude's hook loader.
 */

import { printableExcerpt } from "../excerpt.ts"

/**
 * Longest a held host_poll waits before returning empty. Session exit waits for an in-flight host_poll,
 * so this sets the exit delay. Measured on host 2.1.312, a trivial prompt's exit took 25.9 s at the former
 * 25 s hold, 5.3 s at 1 s and 4.6 s at 250 ms (median of the recorded runs: four at 25 s, five each otherwise),
 * against 4.7 s with no makina plugin
 * on the same machine. Each hold ends in one empty reply, so a shorter hold only raises the poll rate.
 * It must stay below HOST_REQUEST_TIMEOUT_MS.
 */
const BRIDGE_POLL_WAIT_MS = 250

/** Items one host_poll returns at most; the byte budget in deliverQueued is the tighter limit for large items. */
const MAX_POLL_ITEMS = 64

/** UTF-8 byte bound of JSON.stringify(payload), checked on reply. */
const MAX_PAYLOAD_BYTES = 16_384

/**
 * UTF-8 byte bound of one whole host_poll reply. It stays under the MCP result limit Claude Code
 * enforces (about 32 KB of text measured on 2.1.312); a larger result is replaced by an error the
 * mod cannot parse. Items past the bound stay queued for the next poll.
 */
const MAX_POLL_BYTES = 24_576

/** Reserve for the reply envelope around its items, so the items alone never fill MAX_POLL_BYTES. */
const POLL_REPLY_ENVELOPE_BYTES = 256

/** Acked ids remembered so a repeated reply is idempotent. */
const MAX_SETTLED_IDS = 256

/** First retry delay after a mod poll error; doubles per consecutive failure, up to RETRY_BACKOFF_CEILING_MS. */
const BRIDGE_RETRY_BACKOFF_MS = 1000

/**
 * Directory of the bridge credentials, relative to the plugin root: each engine writes its own file, named by its
 * instance, so concurrent sessions of one plugin never overwrite each other's credential.
 */
const BRIDGE_TOKEN_DIRECTORY = ".makina/bridge-tokens"

/** Shape of an engine instance: its process id, a hyphen and 32 lowercase hex digits. */
const BRIDGE_INSTANCE_PATTERN = /^[1-9][0-9]{0,9}-[0-9a-f]{32}$/u

/** The credential path of one engine instance, relative to the plugin root. */
function bridgeTokenRelativePath(instance: string): string {
  return `${BRIDGE_TOKEN_DIRECTORY}/${instance}`
}

/** The only address the role endpoint binds; a role reaches it on loopback and nothing else can. */
const LOOPBACK_HOST = "127.0.0.1"

/** Request header a role process sends its session id in, which must match its token's role. */
const ROLE_SESSION_HEADER = "x-makina-session"

/** JSON value that may cross the bridge. */
type BridgeJson =
  | null
  | boolean
  | number
  | string
  | readonly BridgeJson[]
  | { readonly [key: string]: BridgeJson }

/** One queued host request as delivered by host_poll. */
interface HostRequest {
  /** Queue id, unique per server process lifetime; HOST_REQUEST_ID_PATTERN names its shape. */
  readonly id: string
  readonly payload: BridgeJson
}

/** Refusal reasons the bridge can return with ok:false. */
const BRIDGE_REFUSAL_REASONS = [
  "invalid-arguments",
  "unauthorized",
  "payload-too-large",
  "unknown-id",
  "closed",
  "lane-full",
  "unknown-command",
  "command-failed",
  "nothing-to-stop",
] as const

type BridgeRefusalReason = (typeof BRIDGE_REFUSAL_REASONS)[number]

/** The ok:false arm every bridge result shares: a reason the caller can classify, and a message. */
interface BridgeRefusal {
  readonly ok: false
  readonly reason: BridgeRefusalReason
  readonly message: string
}

/** Builds one bridge refusal; the only place that spells the ok:false arm. */
function bridgeRefusal(reason: BridgeRefusalReason, message: string): BridgeRefusal {
  return { ok: false, reason, message }
}

/** Arguments of the host_poll MCP tool. */
interface HostPollArguments {
  /** Integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
  readonly waitMs: number
  /**
   * Identity of the polling mod loop. A poll from a different loopId supersedes the held poll; a poll
   * repeating the held poll's loopId answers at once without holding or superseding it.
   */
  readonly loopId: string
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_poll. */
type HostPollResult =
  | {
      readonly ok: true
      readonly items: readonly HostRequest[]
      readonly closed: boolean
      readonly superseded?: true
    }
  | BridgeRefusal

/** Arguments of the host_reply MCP tool. */
interface HostReplyArguments {
  readonly id: string
  readonly payload: BridgeJson
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** The poll fields the queue takes, once the credential has been checked. */
type PollRequest = Omit<HostPollArguments, "token">

/** The reply fields the queue takes, once the credential has been checked. */
type ReplyRequest = Omit<HostReplyArguments, "token">

/** The command fields the engine runs, once the credential has been checked. */
type CommandRequest = Omit<HostCommandArguments, "token">

/** Result of host_reply. */
type HostReplyResult =
  | { readonly ok: true; readonly id: string; readonly status: "acked" | "already-acked" }
  | BridgeRefusal

/** Arguments of the host_command MCP tool, which runs one mod command in the engine. */
interface HostCommandArguments {
  /** A command name from the engine's Claude command table. */
  readonly name: string
  /** The raw argument text the person typed after the command name, possibly empty. */
  readonly args: string
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_command: the text the mod shows as the command's output, or the refusal. */
type HostCommandResult = { readonly ok: true; readonly text: string } | BridgeRefusal

/** Result of host_hello: the instance that names this engine's credential file. */
interface HostHelloResult {
  readonly ok: true
  readonly instance: string
}

/** A command the core registered on this engine, as host_status lists it. */
interface HostCommandEntry {
  readonly name: string
  readonly description: string
}

/** The queue's share of host_status: its depth, whether it is closed, and the commands the core holds. */
interface HostQueueStatus {
  readonly ok: true
  readonly queued: number
  readonly closed: boolean
  readonly commands: readonly HostCommandEntry[]
}

/**
 * Result of host_status: the queue's share plus the one-line status the mod pins under the prompt.
 * A null line clears the status: there is no run to show, or, with `unavailable` set, the engine
 * could not read the run's state and `unavailable` says why.
 */
type HostStatusResult =
  | (HostQueueStatus & { readonly statusLine: string | null; readonly unavailable?: string })
  | BridgeRefusal

/** Most characters a status line carries over the bridge; the engine bounds it before it is sent. */
const MAX_STATUS_LINE_CHARACTERS = 300

/**
 * The status line that says the engine could not read the run's state, with the cause after a colon;
 * bounded to the status line size, so the mod and the engine both pin the same text.
 */
function statusUnavailableLine(cause: string): string {
  return printableExcerpt(`status unavailable: ${cause}`, MAX_STATUS_LINE_CHARACTERS)
}

/** Name of the held-poll bridge tool; its calls get their own admission lane. */
const BRIDGE_POLL_TOOL = "host_poll"

/** Name of the reply bridge tool that acks one request by id. */
const BRIDGE_REPLY_TOOL = "host_reply"

/** Name of the status bridge tool that reports the queue and held commands. */
const BRIDGE_STATUS_TOOL = "host_status"

/** Name of the facts bridge tool through which the mod posts the main session's model and effort. */
const BRIDGE_FACTS_TOOL = "host_facts"

/** Name of the command bridge tool that runs one mod command in the engine and returns its text. */
const BRIDGE_COMMAND_TOOL = "host_command"

/** Name of the one bridge tool that takes no credential: it names the engine instance whose credential file to read. */
const BRIDGE_HELLO_TOOL = "host_hello"

/** Names of the bridge MCP tools, which the model must never call. */
const BRIDGE_TOOL_NAMES = [
  BRIDGE_POLL_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_COMMAND_TOOL,
  BRIDGE_HELLO_TOOL,
] as const

/** Longest argument text a mod command accepts; a longer one is refused as invalid-arguments. */
const MAX_COMMAND_ARGS_LENGTH = 1024

/**
 * Longest command output text the engine returns. Its JSON form stays under the MCP result limit even
 * when every character is a control character escaped to six bytes.
 */
const MAX_COMMAND_TEXT_CHARS = 4096

type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number]

/** Longest loop identity the mod may send; a longer one is refused as invalid-arguments. */
const MAX_LOOP_ID_LENGTH = 128

/** Longest bridge credential accepted; a longer or empty one is refused as unauthorized. */
const MAX_BRIDGE_TOKEN_LENGTH = 256

/** Deepest nesting a bridge payload may have; deeper values are refused, never walked further. */
const MAX_BRIDGE_JSON_DEPTH = 32

/** Shape of a queue id: an alphanumeric prefix, a hyphen and a positive decimal sequence. */
const HOST_REQUEST_ID_PATTERN = /^[0-9A-Za-z]{1,64}-[1-9][0-9]{0,15}$/u

/** The HTTP authorization scheme of the bridge credential; the engine writes it and parses it with this name. */
const BEARER_SCHEME = "Bearer"

/** The request header that carries the bridge credential; the engine writes it and the bridge reads it with this name. */
const AUTHORIZATION_HEADER = "Authorization"

export type {
  BridgeJson,
  BridgeRefusal,
  BridgeRefusalReason,
  BridgeToolName,
  CommandRequest,
  HostCommandEntry,
  HostCommandResult,
  HostHelloResult,
  HostPollArguments,
  HostPollResult,
  HostQueueStatus,
  HostReplyArguments,
  HostReplyResult,
  HostRequest,
  HostStatusResult,
  PollRequest,
  ReplyRequest,
}
export {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_INSTANCE_PATTERN,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REFUSAL_REASONS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_STATUS_TOOL,
  BRIDGE_TOKEN_DIRECTORY,
  BRIDGE_TOOL_NAMES,
  bridgeRefusal,
  bridgeTokenRelativePath,
  HOST_REQUEST_ID_PATTERN,
  LOOPBACK_HOST,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_ARGS_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
  MAX_LOOP_ID_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_POLL_BYTES,
  MAX_POLL_ITEMS,
  MAX_SETTLED_IDS,
  MAX_STATUS_LINE_CHARACTERS,
  POLL_REPLY_ENVELOPE_BYTES,
  ROLE_SESSION_HEADER,
  statusUnavailableLine,
}
