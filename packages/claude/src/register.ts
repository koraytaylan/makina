/**
 * Makina's Claude Code mod. It denies model-origin calls to the tool that says where the engine
 * server listens, posts the main loop's model and effort to the engine on each turn step and before
 * each command run, runs the makina slash commands in the engine, and attaches the main chat to the
 * engine server's request stream, on which the server pushes what it has for Claude's surface. The
 * mod asks the server for nothing on a timer: the pane and the band are drawn when the server says
 * there is something new, and no status is pinned under the prompt. This module is loaded by
 * Claude's own loader, so it imports only relative modules and type declarations; the hooks it
 * registers live in the modules beside it.
 */

import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { bindMainAttachment, ensureAttached } from "./modAttach.ts"
import { type MainSession, registerCommandRuns, registerCommands } from "./modCommands.ts"
import { postFactsForStep } from "./modFacts.ts"
import { registerDashboardPane } from "./modPaneRender.ts"
import {
  aimsAtRoleAgent,
  ROLE_CHECK_FAILED_MESSAGE,
  ROLE_DENY_MESSAGE,
  registerRoleHooks,
} from "./modRoles.ts"
import {
  BRIDGE_DENY_MESSAGE,
  detectSessionRole,
  isBridgeTool,
  type SessionRoleKind,
} from "./modSupport.ts"
import type { ModHookContext, Register } from "./modTypes.js"
import { registerProgressBand } from "./progressBandHook.ts"

/**
 * The session ends after which the process, its engine and its agents go on: `/clear` starts the
 * conversation over, and a resume ends the starter session another takes the place of (a resumed
 * launch begins in one first), so neither unloads the mod nor ends its attach.
 */
const PROCESS_CONTINUES_END_REASONS: ReadonlySet<string> = new Set(["clear", "resume"])

const MOD_MAIN_SESSION_REGISTRY_NAME = "claudeModMainSession"

interface ModMainSessionState extends MainSession {
  started: boolean
  chatRole: SessionRoleKind
  commandsRegistered: boolean
  attachChecking: boolean
  autoAttachAttempted: boolean
  controller: AbortController
}

interface ModMainSessionHolder {
  current: ModMainSessionState | undefined
}

function createMainSessionState(previous?: ModMainSessionState): ModMainSessionState {
  const controller = new AbortController()
  let interactive = false
  let turnId: string | undefined
  if (previous !== undefined && !previous.controller.signal.aborted) {
    ;({ interactive, turnId } = previous)
  }
  return {
    started: false,
    chatRole: "unknown",
    commandsRegistered: false,
    attachChecking: false,
    autoAttachAttempted: false,
    interactive,
    turnId,
    attachment: { running: false },
    controller,
    ending: controller.signal,
  }
}

async function resolveMainChat($: ModHookContext, session: ModMainSessionState): Promise<boolean> {
  if (session.chatRole !== "unknown") {
    return session.chatRole === "main"
  }
  const detected = await detectSessionRole($)
  if (detected !== "unknown") {
    session.chatRole = detected
  }
  return detected === "main"
}

function attachMainSessionOnce(
  $: ModHookContext,
  session: ModMainSessionState,
  signal: AbortSignal,
): void {
  if (!session.commandsRegistered) {
    session.commandsRegistered = true
    registerCommands($)
  }
  if (!session.autoAttachAttempted) {
    session.autoAttachAttempted = true
    ensureAttached($, session.attachment, signal)
  }
}

async function ensureMainChatAttached(
  $: ModHookContext,
  session: ModMainSessionState,
): Promise<void> {
  if (
    session.chatRole === "role" ||
    session.autoAttachAttempted ||
    session.attachment.running ||
    session.ending.aborted ||
    session.attachChecking
  ) {
    return
  }
  session.attachChecking = true
  try {
    if (!(await resolveMainChat($, session)) || session.ending.aborted) {
      return
    }
    attachMainSessionOnce($, session, session.ending)
  } finally {
    session.attachChecking = false
  }
}

function registerMainHooks(on: Parameters<Register>[0], session: ModMainSessionState): void {
  const unload = session.controller
  on("session.start", async ($, e, next) => {
    if (!session.started) {
      session.started = true
      if (await resolveMainChat($, session)) {
        session.interactive = e.isInteractive
        // Claude Code draws a plugin status as a pinned notice, so none is shown; this clears an earlier version's line.
        $.ui.status(undefined)
        attachMainSessionOnce($, session, unload.signal)
      }
    }
    return next(e)
  })
  on("turn.start", ($, e, next) => {
    if (e.agentId === undefined) {
      session.turnId = e.turnId
      ignoreRejection(ensureMainChatAttached($, session))
    }
    return next(e)
  })
  on("session.end", (_$, e, next) => {
    if (PROCESS_CONTINUES_END_REASONS.has(e.reason)) {
      return next(e)
    }
    unload.abort()
    return next(e)
  })
  on("ui.render", ($, e, next) => {
    ignoreRejection(ensureMainChatAttached($, session))
    return next(e)
  })
}

function registerToolAndStepHooks(on: Parameters<Register>[0], session: ModMainSessionState): void {
  on("tool.call", async ($, e, next) => {
    ignoreRejection(ensureMainChatAttached($, session))
    // Fail closed: a bridge call whose origin is not this plugin, or unknown, is denied.
    if (next.origin?.plugin !== $.plugin.name) {
      if (isBridgeTool($, e.tool)) {
        return { deny: BRIDGE_DENY_MESSAGE }
      }
      if (await aimsAtRoleAgent($, e)) {
        return { deny: ROLE_DENY_MESSAGE }
      }
    }
    return next(e)
  }).catch((_context, e, next) => {
    if (next.called) {
      return next(e)
    }
    return { deny: ROLE_CHECK_FAILED_MESSAGE }
  })
  on("turn.step", async function* ($, e, next) {
    if (e.agentId === undefined && (await resolveMainChat($, session))) {
      postFactsForStep($, e.effort)
      ignoreRejection(ensureMainChatAttached($, session))
    }
    return yield* next(e)
  })
}

export const register: Register = (on) => {
  const holder = reloadSafeRegistry(
    MOD_MAIN_SESSION_REGISTRY_NAME,
    (): ModMainSessionHolder => ({ current: undefined }),
  )
  const previous = holder.current
  const session = createMainSessionState(previous)
  if (previous !== undefined && !previous.controller.signal.aborted) {
    previous.controller.abort()
  }
  holder.current = session
  bindMainAttachment(session.attachment, session.controller.signal)
  registerDashboardPane(on)
  registerProgressBand(on)
  registerRoleHooks(on, session.controller.signal)
  registerMainHooks(on, session)
  registerCommandRuns(on, session)
  registerToolAndStepHooks(on, session)
}
