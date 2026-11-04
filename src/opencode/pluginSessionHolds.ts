import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { clearOldContext } from "../contextBudget.ts"
import { noop } from "../noop.ts"
import type { SessionApi } from "../sessions.ts"
import { type ExecutionHold, isAnchorTranscript } from "./locationAnchor.ts"
import type { EnvironmentRegistry } from "./pluginSessionRegistry.ts"

/**
 * Hold registered sessions' steps in the host's `context` hook, which runs inside
 * the session's execution before any model request. A location anchor no live
 * hold claims (a turn the host resumed after a restart) fails at once, so it
 * never reaches a model either. A factory role's request is bounded by clearing
 * its oldest tool outputs and older reasoning; the stored transcript is never
 * changed.
 */
function registerHolds(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("context", (event: SessionContext) => {
    const hold = registry.holds.get(event.sessionID)
    if (hold) {
      hold.engage()
      return hold.held
    }
    if (isAnchorTranscript(event.messages)) {
      throw new Error("refused: this location anchor's background run is no longer active")
    }
    const role = registry.sessions.get(event.sessionID)
    if (role) {
      role.clearedContext ??= new Set()
      clearOldContext(event.messages, role.clearedContext)
    }
  })
}

/** Register a hold for `sessionID`; releasing it fails the held step and forgets it. */
function holdExecution(
  registry: EnvironmentRegistry,
  owner: symbol,
  sessionId: string,
): ExecutionHold {
  registry.holds.get(sessionId)?.release()
  let engage: () => void = noop
  const engaged = new Promise<void>((resolve) => {
    engage = resolve
  })
  let fail: (error: Error) => void = noop
  const held = new Promise<never>((_resolve, reject) => {
    fail = reject
  })
  // The host may already have abandoned the step (interrupted), leaving no awaiter.
  held.catch(noop)
  const release = (): void => {
    if (registry.holds.get(sessionId)?.held === held) {
      registry.holds.delete(sessionId)
    }
    fail(new Error("makina released this location anchor"))
  }
  registry.holds.set(sessionId, { owner, engage, held, release })
  return { engaged, release }
}

/** Record each admitted prompt message so delivery can prove host-observed admission. */
function registerAdmissions(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("prompt", (event) => {
    registry.prompts.get(event.sessionID)?.observed.add(event.messageID)
  })
}

/** Whether the admission hook observed a request other than the queried prompt in that session. */
function foreignAdmission(
  registry: EnvironmentRegistry,
): NonNullable<SessionApi["foreignAdmission"]> {
  return (input) =>
    [...(registry.prompts.get(input.sessionID)?.observed ?? [])].some((id) => id !== input.promptID)
}

export { foreignAdmission, holdExecution, registerAdmissions, registerHolds }
