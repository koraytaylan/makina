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
import { BRIDGE_DENY_MESSAGE, isBridgeTool, isMainChatSession } from "./modSupport.ts"
import type { Register } from "./modTypes.js"
import { registerProgressBand } from "./progressBandHook.ts"

/** The session end `/clear` raises: the conversation starts over, but the session, its engine and its agents go on. */
const CLEAR_END_REASON = "clear"

const MOD_MAIN_SESSION_REGISTRY_NAME = "claudeModMainSession"

interface ModMainSessionState extends MainSession {
  started: boolean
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
    interactive,
    turnId,
    attachment: { running: false },
    controller,
    ending: controller.signal,
  }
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
  const unload = session.controller
  bindMainAttachment(session.attachment, unload.signal)
  registerDashboardPane(on)
  registerProgressBand(on)
  registerRoleHooks(on, unload.signal)
  on("session.start", async ($, e, next) => {
    if (!session.started) {
      session.started = true
      if (await isMainChatSession($)) {
        session.interactive = e.isInteractive
        // Claude Code draws a plugin status as a pinned notice, so none is shown; this clears an earlier version's line.
        $.ui.status(undefined)
        registerCommands($)
        ensureAttached($, session.attachment, unload.signal)
      }
    }
    return next(e)
  })
  on("turn.start", (_context, e, next) => {
    if (e.agentId === undefined) {
      session.turnId = e.turnId
    }
    return next(e)
  })
  registerCommandRuns(on, session)
  on("session.end", (_$, e, next) => {
    if (e.reason === CLEAR_END_REASON) {
      return next(e)
    }
    unload.abort()
    return next(e)
  })
  on("tool.call", async ($, e, next) => {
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
    if (e.agentId === undefined && (await isMainChatSession($))) {
      postFactsForStep($, e.effort)
    }
    return yield* next(e)
  })
}
