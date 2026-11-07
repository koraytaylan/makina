/**
 * Makina's Claude Code mod. It starts the bridge loop on session.start, aborts it and settles its
 * held poll on session.end, denies model-origin calls to the bridge tools, posts the main
 * loop's model and effort to the engine on each turn step and before each command run, and runs
 * the makina slash commands in the engine through host_command. It delivers queued requests on
 * Claude's surface: reports are submitted as prompts, notices are toasts, activity goes to the
 * debug log, summaries are written on the transcript (after the reply of a makina command
 * that is running), planning questions are asked in dialogs, command results are toasted, the
 * pane and the progress band refresh once a second, no status is pinned under the prompt (a line an
 * earlier version pinned is cleared at session start), role requests run on the host's agent services,
 * and every decision stays in the engine. This
 * module is loaded by Claude's own loader, so it imports only relative modules and type
 * declarations; the hooks it registers live in the modules beside it (modSupport, modPane,
 * modStatus, modFacts, modBridge, modQuestions, modCommands and modRoles).
 */

import { settleHeldPoll, startLoop } from "./modBridge.ts"
import { type MainSession, registerCommandRuns, registerCommands } from "./modCommands.ts"
import { postFactsForStep } from "./modFacts.ts"
import { registerDashboardPane } from "./modPane.ts"
import { openPlanAction } from "./modPlanActions.ts"
import {
  aimsAtRoleAgent,
  ROLE_CHECK_FAILED_MESSAGE,
  ROLE_DENY_MESSAGE,
  registerRoleHooks,
} from "./modRoles.ts"
import { startRefreshTick } from "./modStatus.ts"
import { BRIDGE_DENY_MESSAGE, isBridgeTool, isMainChatSession } from "./modSupport.ts"
import type { Register } from "./modTypes.js"
import { registerProgressBand } from "./progressBandHook.ts"

/** The session end `/clear` raises: the conversation starts over, but the session, its engine and its agents go on. */
const CLEAR_END_REASON = "clear"

export const register: Register = (on) => {
  const unload = new AbortController()
  registerDashboardPane(on, openPlanAction)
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
        startLoop($, unload.signal)
        registerCommands($)
        startRefreshTick($, unload.signal)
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
  on("session.end", async ($, e, next) => {
    if (e.reason === CLEAR_END_REASON) {
      return next(e)
    }
    unload.abort()
    if (await isMainChatSession($)) {
      settleHeldPoll($, unload.signal)
    }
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
