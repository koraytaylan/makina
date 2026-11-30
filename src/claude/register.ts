/**
 * Makina's Claude Code mod. It denies model-origin calls to the bridge tools, posts the main
 * loop's model and effort to the engine on each turn step and before each command run, and runs
 * the makina slash commands in the engine through host_command. The mod holds no poll loop, so the
 * engine's queued requests are not delivered to Claude's surface. The pane and the band are drawn
 * on demand, and no status is pinned under the prompt. This module is loaded by Claude's own
 * loader, so it imports only relative modules and type declarations; the hooks it registers live
 * in the modules beside it.
 */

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

export const register: Register = (on) => {
  const unload = new AbortController()
  registerDashboardPane(on)
  registerProgressBand(on)
  registerRoleHooks(on, unload.signal)
  let started = false
  // Commands start no turn of their own; the main loop's turn id is the one /makina-stop aborts.
  const session: MainSession = { interactive: false, turnId: undefined }
  on("session.start", async ($, e, next) => {
    if (!started) {
      started = true
      if (await isMainChatSession($)) {
        session.interactive = e.isInteractive
        // Claude Code draws a plugin status as a pinned notice, so none is shown; this clears an earlier version's line.
        $.ui.status(undefined)
        registerCommands($)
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
