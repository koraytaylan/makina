/**
 * Makina's Claude Code mod. It starts the bridge loop on session.start, aborts it and settles its
 * held poll on session.end, denies model-origin calls to the bridge tools, posts the main
 * session's model and effort to the engine on each turn step and before each command run, and runs
 * the makina slash commands in the engine through host_command. It delivers queued requests on
 * Claude's surface: reports are submitted as prompts, notices are toasts, activity goes to the
 * debug log, summaries are written on the transcript (after the reply of a makina command
 * that is running), planning questions are asked in dialogs, command results are toasted, the
 * engine's status line is pinned under the prompt, and every decision stays in the engine. This
 * module is loaded by Claude's own loader, so it imports only relative modules and type
 * declarations; the hooks it registers live in the modules beside it (modSupport, modPane,
 * modStatus, modFacts, modBridge, modQuestions and modCommands).
 */

import { settleHeldPoll, startLoop } from "./modBridge.ts"
import { type MainSession, registerCommandRuns, registerCommands } from "./modCommands.ts"
import { postFactsForStep } from "./modFacts.ts"
import { registerDashboardPane } from "./modPane.ts"
import { startStatusRefresh } from "./modStatus.ts"
import { BRIDGE_DENY_MESSAGE, isBridgeTool, isMainChatSession } from "./modSupport.ts"
import type { Register } from "./modTypes.js"
import { registerProgressBand } from "./progressBandHook.ts"

export const register: Register = (on) => {
  const unload = new AbortController()
  registerDashboardPane(on)
  registerProgressBand(on)
  let started = false
  // Commands start no turn of their own; the turn id is the one /makina-stop aborts.
  const session: MainSession = { interactive: false, turnId: undefined }
  on("session.start", async ($, e, next) => {
    if (!started) {
      started = true
      if (await isMainChatSession($)) {
        session.interactive = e.isInteractive
        startLoop($, unload.signal)
        registerCommands($)
        startStatusRefresh($, unload.signal)
      }
    }
    return next(e)
  })
  on("turn.start", (_context, e, next) => {
    session.turnId = e.turnId
    return next(e)
  })
  registerCommandRuns(on, session)
  on("session.end", async ($, e, next) => {
    unload.abort()
    if (await isMainChatSession($)) {
      $.ui.status(undefined)
      settleHeldPoll($, unload.signal)
    }
    return next(e)
  })
  on("tool.call", ($, e, next) => {
    // Fail closed: a bridge call whose origin is not this plugin, or unknown, is denied.
    if (isBridgeTool($, e.tool) && next.origin?.plugin !== $.plugin.name) {
      return Promise.resolve({ deny: BRIDGE_DENY_MESSAGE })
    }
    return next(e)
  })
  on("turn.step", async function* ($, e, next) {
    if (await isMainChatSession($)) {
      postFactsForStep($, e.effort)
    }
    return yield* next(e)
  })
}
