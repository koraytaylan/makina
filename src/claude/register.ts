/**
 * Makina's Claude Code mod. It starts the bridge loop on session.start, aborts it and settles its
 * held poll on session.end, denies model-origin calls to the bridge tools, and posts the main
 * session's model and effort to the engine on each turn step. It delivers queued requests on
 * Claude's surface: reports are submitted as prompts, notices and activity are shown on the
 * transcript (notices also as a toast), and every decision stays in the engine. This module is
 * loaded by Claude's own loader, so it imports only relative modules and type declarations.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { errorMessage } from "../errorMessage.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection, noop } from "../noop.ts"
import { MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import { isPlainRecord } from "../record.ts"
import {
  BRIDGE_FACTS_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_TOKEN_RELATIVE_PATH,
  BRIDGE_TOOL_NAMES,
  type BridgeJson,
  type HostRequest,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "./bridgeProtocol.ts"
import { parseToolPayload } from "./bridgeReplies.ts"
import { isHostRequestPayload } from "./bridgeRequests.ts"
import { type ModLoopPorts, newDeliveryState, runModLoop } from "./modLoop.ts"
import type { ModHookContext, ModOn, Register } from "./modTypes.js"

/** MCP server key in .mcp.json, the tool namespace; the mod calls it as `plugin:<plugin name>:<key>`. */
const MAKINA_MCP_SERVER_KEY = MAKINA_TOOL_NAMESPACE.name

/** Refusal shown to the model when it calls a host-only bridge tool directly. */
const BRIDGE_DENY_MESSAGE = "This is an internal makina bridge tool reserved for the makina mod."

/** Transcript text of a loop that another poll superseded; the mod restarts it under a new id. */
const SUPERSEDED_LOOP_TEXT = "bridge loop superseded by another poll; restarting"

/** Radix of the random loop id, and the offset that drops the leading "0." of the random fraction. */
const LOOP_ID_RADIX = 36
const LOOP_ID_RANDOM_OFFSET = 2

/** Transcript line prefix for everything the mod shows the person. */
const MOD_LOG_PREFIX = "makina"

/** Name of the handler the mod records on every applied request, so the engine can attribute its ack. */
const MOD_HANDLER = "makina-mod"

/** Registry name of the facts the mod last posted, so an unchanged turn step posts nothing. */
const FACTS_REGISTRY_NAME = "claudeModFacts"

/** Result of $.prompt.submit: the prompt it submitted, or the reason a hook dropped it. */
type ModSubmitResult = { readonly text: string } | { readonly drop: string }

/**
 * The host services the mod uses beyond the subset modTypes.d.ts declares: prompt submission, the
 * toast surface, the main session's model, and the turn.step hook. Claude's loader supplies them at
 * runtime; deliveryContext and the on-cast below are the only places that bridge the declared gap.
 */
interface ModDeliveryServices {
  readonly prompt: {
    readonly submit: (input: { readonly text: string }) => Promise<ModSubmitResult>
  }
  readonly session: { readonly model: () => string | Promise<string> }
  readonly ui: ModHookContext["ui"] & {
    readonly toast: (text: string) => void
  }
}

/** The context every mod handler receives, with the delivery services present. */
type ModDeliveryContext = ModHookContext & ModDeliveryServices

/** turn.step input: the effort the step runs at, as Claude reports it. */
interface ModTurnStep {
  readonly effort: string | number
}

/** A turn.step handler: it receives `$`, the step, and `next` to continue the hook chain. */
type ModTurnStepHandler = (
  $: ModHookContext,
  event: ModTurnStep,
  next: (event: ModTurnStep) => Promise<unknown>,
) => Promise<unknown>

/** The hook registrar with turn.step added, which modTypes.d.ts does not yet declare. */
type ModOnWithTurnStep = ModOn & ((event: "turn.step", handler: ModTurnStepHandler) => void)

/** The facts last posted to the engine, as the key that identifies them. */
interface PostedFacts {
  key: string | undefined
}

/** The namespaced MCP server key the mod calls the engine by. */
function serverName($: ModHookContext): string {
  return `plugin:${$.plugin.name}:${MAKINA_MCP_SERVER_KEY}`
}

/** Shows one line on the transcript, the only surface the mod writes to, with the mod's prefix. */
function logTranscript($: ModHookContext, text: string): void {
  $.ui.log(`${MOD_LOG_PREFIX}: ${text}`, { to: "transcript" })
}

/**
 * The delivery context of a mod hook. The loader passes the full host services; the declared
 * ModHookContext omits them, so this is the one place that names them.
 */
function deliveryContext($: ModHookContext): ModDeliveryContext {
  return $ as ModDeliveryContext
}

/**
 * The namespaced name the model sees for one of this plugin's MCP tools, as Claude Code spells
 * it: `mcp__plugin_<plugin>_<server key>__<tool>`.
 */
function mcpToolName(pluginName: string, tool: string): string {
  return `mcp__plugin_${pluginName}_${MAKINA_MCP_SERVER_KEY}__${tool}`
}

/**
 * Starts one bridge loop; a failure that escapes the loop is shown to the person. The dedupe state
 * is registry-held, so a loop that succeeds an aborted one never re-applies its unacked effects.
 * A poll from another caller can supersede this loop while the session lives; the loop then restarts
 * under a new id after a doubling delay per consecutive supersede, so two live loops cannot
 * supersede each other in a hot loop, and a foreign poll never leaves the session without its bridge.
 * `supersedes` counts the consecutive supersedes this restart chain has absorbed; a loop that
 * completed a poll of its own was healthy, so its supersede starts the chain over at the base delay.
 */
function startLoop($: ModHookContext, signal: AbortSignal, supersedes = 0): void {
  const delivery = reloadSafeRegistry("claudeModDelivery", newDeliveryState)
  const health: { polled: boolean } = { polled: false }
  const ports = bridgePorts($, () => {
    health.polled = true
  })
  runModLoop({ loopId: newLoopId(), ports, signal, delivery }).then(
    (exit) => {
      if (exit === "superseded" && !signal.aborted) {
        logTranscript($, SUPERSEDED_LOOP_TEXT)
        // A healthy restart counts as the first supersede of a fresh chain.
        let attempt = supersedes + 1
        if (health.polled) {
          attempt = 1
        }
        const delay = doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, attempt)
        sleepFor($, delay, signal).then(() => {
          if (!signal.aborted) {
            startLoop($, signal, attempt)
          }
        })
      }
    },
    (error: unknown) => {
      logTranscript($, `bridge loop stopped: ${errorMessage(error)}`)
    },
  )
}

/**
 * Sends a zero-wait host_poll under a new loop id at session end. The settle is best-effort: it
 * does not reach the server once the session has ended, so the close still waits out the held
 * poll (docs/claude-code-port.md, Known gaps). A failure is reported on the transcript, since no
 * caller awaits the settle.
 */
async function settleHeldPoll($: ModHookContext): Promise<void> {
  try {
    const token = await readBridgeToken($)
    await bridgePorts($, noop).poll({ waitMs: 0, loopId: newLoopId(), token })
  } catch (error) {
    logTranscript($, `session end could not settle the held poll: ${errorMessage(error)}`)
  }
}

/** Identity of one loop: a clock stamp plus a random suffix, unique per session.start. */
function newLoopId(): string {
  return `${Date.now().toString(LOOP_ID_RADIX)}-${Math.random()
    .toString(LOOP_ID_RADIX)
    .slice(LOOP_ID_RANDOM_OFFSET)}`
}

/** Whether a tool call names one of this plugin's host-only bridge tools. */
function isBridgeTool($: ModHookContext, tool: string): boolean {
  return BRIDGE_TOOL_NAMES.some((name) => tool === mcpToolName($.plugin.name, name))
}

/** Wires the loop to the plugin's MCP server, the credential file, the clock, the surfaces and the transcript. */
function bridgePorts($: ModHookContext, pollCompleted: () => void): ModLoopPorts {
  const server = serverName($)
  return {
    poll: (args) => $.mcp.call(server, BRIDGE_POLL_TOOL, { ...args }),
    reply: (args) => $.mcp.call(server, BRIDGE_REPLY_TOOL, { ...args }),
    apply: (request) => applyRequest(deliveryContext($), request),
    pollCompleted,
    sleep: (ms, signal) => sleepFor($, ms, signal),
    readToken: () => readBridgeToken($),
    report: (message) => {
      logTranscript($, message)
    },
  }
}

/**
 * Delivers one queued request on Claude's surface and resolves the payload the engine acks. A
 * report is submitted as a prompt (a hook drop is its own outcome), a notice is shown on the
 * transcript and as a toast, and an activity is shown on the transcript; none of them starts a
 * turn except a submitted report. A ui.refresh has no surface in this mod yet, so it is
 * acknowledged without effect. A payload of no known kind is acknowledged as unrecognized, after a
 * transcript line, so the queue is not wedged and nothing is applied.
 */
async function applyRequest($: ModDeliveryContext, request: HostRequest): Promise<BridgeJson> {
  const { payload } = request
  if (!isHostRequestPayload(payload)) {
    logTranscript($, `request ${request.id} has no known kind and was not applied`)
    return { handledBy: MOD_HANDLER, outcome: "unrecognized" }
  }
  if (payload.kind === "report") {
    const submitted = await $.prompt.submit({ text: payload.text })
    if ("drop" in submitted) {
      return { handledBy: MOD_HANDLER, outcome: "dropped", reason: submitted.drop }
    }
    return { handledBy: MOD_HANDLER, outcome: "submitted" }
  }
  if (payload.kind === "notice") {
    logTranscript($, payload.text)
    $.ui.toast(payload.text)
    return { handledBy: MOD_HANDLER, outcome: "shown" }
  }
  if (payload.kind === "activity") {
    logTranscript($, payload.text)
    return { handledBy: MOD_HANDLER, outcome: "logged" }
  }
  return { handledBy: MOD_HANDLER, outcome: "refresh-acknowledged" }
}

/** Refusal text of a host_facts reply, or a note that the reply had no shape the mod knows. */
function factsRefusal(payload: unknown): string {
  if (isPlainRecord(payload) && typeof payload.message === "string") {
    return payload.message
  }
  return "unexpected reply"
}

/**
 * Posts the main session's model and effort to the engine when either differs from what was last
 * posted. The posted key is recorded only after the engine accepts the facts, so a refused post is
 * retried on the next step.
 */
async function postFacts($: ModDeliveryContext, effort: string | number): Promise<void> {
  const facts = { model: await $.session.model(), effort: String(effort) }
  const key = JSON.stringify([facts.model, facts.effort])
  const posted = reloadSafeRegistry(FACTS_REGISTRY_NAME, (): PostedFacts => ({ key: undefined }))
  if (posted.key === key) {
    return
  }
  const token = await readBridgeToken($)
  const payload = parseToolPayload(
    await $.mcp.call(serverName($), BRIDGE_FACTS_TOOL, { ...facts, token }),
  )
  if (!(isPlainRecord(payload) && payload.ok === true)) {
    throw new Error(`host_facts refused: ${factsRefusal(payload)}`)
  }
  posted.key = key
}

/** Posts the facts for one turn step; a failure is shown on the transcript and never stops the turn. */
function postFactsForStep($: ModHookContext, effort: string | number): void {
  ignoreRejection(
    postFacts(deliveryContext($), effort).catch((error: unknown) => {
      logTranscript($, `host facts not posted: ${errorMessage(error)}`)
    }),
  )
}

/** Resolves after `ms`, or as soon as `signal` aborts, cancelling the clock timer. */
function sleepFor($: ModHookContext, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = (): void => {
      timer.cancel()
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = $.clock.after(ms, finish)
    signal.addEventListener("abort", finish, { once: true })
  })
}

/**
 * Reads the credential the engine wrote. The model runs as the same user and can rewrite the
 * file, so an empty or over-long credential is refused before the loop sends it. The declared
 * `$.fs.read` takes no byte bound, so the length check after the read is the only gate.
 */
async function readBridgeToken($: ModHookContext): Promise<string> {
  const token = (await $.fs.read(`${$.plugin.root}/${BRIDGE_TOKEN_RELATIVE_PATH}`)).trim()
  if (token === "") {
    throw new Error("bridge credential file is empty")
  }
  if (token.length > MAX_BRIDGE_TOKEN_LENGTH) {
    throw new Error(`bridge credential file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`)
  }
  return token
}

export const register: Register = (on) => {
  const unload = new AbortController()
  let started = false
  on("session.start", ($, e, next) => {
    if (!started) {
      started = true
      startLoop($, unload.signal)
    }
    return next(e)
  })
  on("session.end", ($, e, next) => {
    unload.abort()
    settleHeldPoll($)
    return next(e)
  })
  on("tool.call", ($, e, next) => {
    // Fail closed: a bridge call whose origin is not this plugin, or unknown, is denied.
    if (isBridgeTool($, e.tool) && next.origin?.plugin !== $.plugin.name) {
      return Promise.resolve({ deny: BRIDGE_DENY_MESSAGE })
    }
    return next(e)
  })
  // The turn.step registration goes through the one declared-gap cast, see ModOnWithTurnStep.
  const onWithTurnStep = on as ModOnWithTurnStep
  onWithTurnStep("turn.step", ($, e, next) => {
    postFactsForStep($, e.effort)
    return next(e)
  })
}

export {
  applyRequest,
  BRIDGE_DENY_MESSAGE,
  MOD_LOG_PREFIX,
  mcpToolName,
  postFacts,
  SUPERSEDED_LOOP_TEXT,
}
