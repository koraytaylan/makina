/**
 * Pure wire contract between the Claude Code mod and the engine server: the calls the mod makes over
 * the server's Unix socket, the requests the server pushes to the mod, their types, named caps and
 * refusal reasons. It imports nothing, so the mod can load this module inside Claude's hook loader.
 */

/** UTF-8 byte bound of JSON.stringify(payload), checked on reply. */
const MAX_PAYLOAD_BYTES = 16_384

/** Acked ids remembered so a repeated reply is idempotent. */
const MAX_SETTLED_IDS = 256

/** First delay before the mod retries a failed delivery or attaches again; doubles per consecutive failure, up to RETRY_BACKOFF_CEILING_MS. */
const BRIDGE_RETRY_BACKOFF_MS = 1000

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

/** One queued host request as the engine server pushes it to the attached mod. */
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

/** Body of the host_reply call, which acks one pushed request with the mod's answer to it. */
interface ReplyRequest {
  readonly id: string
  readonly payload: BridgeJson
}

/** Result of host_reply. */
type HostReplyResult =
  | { readonly ok: true; readonly id: string; readonly status: "acked" | "already-acked" }
  | BridgeRefusal

/** Body of the host_command call, which runs one mod command in the engine. */
interface CommandRequest {
  /** A command name from the engine's Claude command table. */
  readonly name: string
  /** The raw argument text the person typed after the command name, possibly empty. */
  readonly args: string
}

/** Result of host_command: the text the mod shows as the command's output, or the refusal. */
type HostCommandResult = { readonly ok: true; readonly text: string } | BridgeRefusal

/** Result of host_role_event: the event was taken, or the refusal. */
type HostRoleEventResult = { readonly ok: true } | BridgeRefusal

/** Result of host_facts: whether the posted facts differ from the ones held, or the refusal. */
type HostFactsResult = { readonly ok: true; readonly changed: boolean } | BridgeRefusal

/** What a bridge call answers: its own result, or the refusal every call shares. */
type BridgeCallResult = HostReplyResult | HostFactsResult | HostRoleEventResult | HostCommandResult

/**
 * Result of host_hello: where this session's engine server listens and where its credential is kept.
 * Both are paths, never the credential itself, so the answer holds nothing a model could use.
 */
interface HostHelloResult {
  readonly ok: true
  /** Absolute path of the server's Unix socket. */
  readonly socket: string
  /** Absolute path of the file that holds the server's bearer credential. */
  readonly credential: string
}

/** The call that acks one pushed request by id. */
const BRIDGE_REPLY_CALL = "host_reply"

/** The call through which the mod posts the main session's model and effort. */
const BRIDGE_FACTS_CALL = "host_facts"

/** The call that runs one mod command in the engine and returns its text. */
const BRIDGE_COMMAND_CALL = "host_command"

/** The call through which the mod posts a role agent's turn end, in parts. */
const BRIDGE_ROLE_EVENT_CALL = "host_role_event"

/**
 * The one MCP tool the engine keeps for the mod. It takes no credential and answers two paths: the
 * mod's tool.call hook denies it to every model all the same.
 */
const BRIDGE_HELLO_TOOL = "host_hello"

/** The calls the mod makes over the engine server's socket, each a POST under BRIDGE_CALL_PATH. */
const BRIDGE_CALL_NAMES = [
  BRIDGE_REPLY_CALL,
  BRIDGE_FACTS_CALL,
  BRIDGE_COMMAND_CALL,
  BRIDGE_ROLE_EVENT_CALL,
] as const

/** The URL the mod's calls name. Over a Unix socket only its path is read; the host is a label. */
const ENGINE_ORIGIN = "http://makina"

/** Path prefix of a bridge call: the call's name follows it. */
const BRIDGE_CALL_PATH = "/bridge/"

/** Path of the stream on which the server pushes its queued requests to the mod's attach process. */
const ENGINE_ATTACH_PATH = "/attach"

/** Path of the stream a relay carries Claude Code's MCP traffic on. */
const ENGINE_MCP_PATH = "/mcp"

/**
 * Most bytes of one bridge call's body. A command's argument text has no bound of its own, so this
 * is what one line of MCP traffic may carry: `MAX_MCP_LINE_BYTES` of `contract.ts`, spelled again
 * because this module imports nothing.
 */
const MAX_BRIDGE_BODY_BYTES = 1_048_576

/** Longest the mod waits for a command's answer: the most Claude Code allows one request. */
const ENGINE_COMMAND_TIMEOUT_MS = 600_000

/** Longest the mod waits for any other call's answer. */
const ENGINE_CALL_TIMEOUT_MS = 30_000

/** Close code of an attach stream a newer one replaced. */
const ATTACH_SUPERSEDED_CODE = 4001

/** Exit code of an attach process whose stream a newer one replaced: the mod does not attach again. */
const ATTACH_SUPERSEDED_EXIT = 3

/** The first line an attach process writes, once the server accepted its stream; every later line is one request. */
const ATTACHED_LINE = "attached"

/**
 * Most requests the queue keeps unanswered. Past it, the oldest request no producer waits on is
 * dropped, so a session whose mod never attaches cannot grow the queue without bound.
 */
const MAX_UNACKED_REQUESTS = 1024

/** Longest command output text the engine returns. */
const MAX_COMMAND_TEXT_CHARS = 4096

type BridgeCallName = (typeof BRIDGE_CALL_NAMES)[number]

/** Longest path host_hello may answer; a longer one is refused by the mod. */
const MAX_ENGINE_PATH_CHARACTERS = 1024

/** Longest bridge credential accepted; a longer or empty one is refused as unauthorized. */
const MAX_BRIDGE_TOKEN_LENGTH = 256

/** Deepest nesting a bridge payload may have; deeper values are refused, never walked further. */
const MAX_BRIDGE_JSON_DEPTH = 32

/** Shape of a queue id: an alphanumeric prefix, a hyphen and a positive decimal sequence. */
const HOST_REQUEST_ID_PATTERN = /^[0-9A-Za-z]{1,64}-[1-9][0-9]{0,15}$/u

/** The HTTP authorization scheme of a bearer credential; the engine and the mod write and parse it with this name. */
const BEARER_SCHEME = "Bearer"

/** The request header that carries a bearer credential. */
const AUTHORIZATION_HEADER = "Authorization"

export type {
  BridgeCallName,
  BridgeCallResult,
  BridgeJson,
  BridgeRefusal,
  BridgeRefusalReason,
  CommandRequest,
  HostCommandResult,
  HostFactsResult,
  HostHelloResult,
  HostReplyResult,
  HostRequest,
  HostRoleEventResult,
  ReplyRequest,
}
export {
  ATTACH_SUPERSEDED_CODE,
  ATTACH_SUPERSEDED_EXIT,
  ATTACHED_LINE,
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  BRIDGE_CALL_NAMES,
  BRIDGE_CALL_PATH,
  BRIDGE_COMMAND_CALL,
  BRIDGE_FACTS_CALL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_REFUSAL_REASONS,
  BRIDGE_REPLY_CALL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_ROLE_EVENT_CALL,
  bridgeRefusal,
  ENGINE_ATTACH_PATH,
  ENGINE_CALL_TIMEOUT_MS,
  ENGINE_COMMAND_TIMEOUT_MS,
  ENGINE_MCP_PATH,
  ENGINE_ORIGIN,
  HOST_REQUEST_ID_PATTERN,
  LOOPBACK_HOST,
  MAX_BRIDGE_BODY_BYTES,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
  MAX_ENGINE_PATH_CHARACTERS,
  MAX_PAYLOAD_BYTES,
  MAX_SETTLED_IDS,
  MAX_UNACKED_REQUESTS,
  ROLE_SESSION_HEADER,
}
