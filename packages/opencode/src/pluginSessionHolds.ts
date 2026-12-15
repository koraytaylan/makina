import { clearOldContext } from "@makina/core/contextBudget.ts"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { noop } from "@makina/core/noop.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { type ExecutionHold, isAnchorTranscript } from "./locationAnchor.ts"
import type { EnvironmentRegistry, RoleEnvironment } from "./pluginSessionRegistry.ts"

/**
 * Hold registered sessions' steps in the host's `context` hook, which runs inside
 * the session's execution before any model request. A location anchor no live
 * hold claims (a turn the host resumed after a restart) fails at once, so it
 * never reaches a model either. A factory role's request is bounded by clearing
 * its oldest tool outputs and older reasoning; the stored transcript is never
 * changed. A role past its step limit fails here, before that model request.
 */
function registerHolds(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("context", (event: SessionContext) => {
    const hold = registry.holds.get(event.sessionID)
    if (hold) {
      hold.engage()
      return hold.held
    }
    if (isAnchorTranscript(event.messages)) {
      throw new Error(refusalOf("this location anchor's background run is no longer active"))
    }
    const role = registry.sessions.get(event.sessionID)
    if (role) {
      role.lastActivityAt = Date.now()
      spendRoleStep(role)
      role.clearedContext ??= new Set()
      clearOldContext(event.messages, role.clearedContext)
    }
  })
}

/** Count one model step of `role`'s turn, failing it past the role's step limit. */
function spendRoleStep(role: RoleEnvironment): void {
  role.steps = (role.steps ?? 0) + 1
  if (role.stepLimit !== undefined && role.steps > role.stepLimit) {
    throw new Error(`role turn spent its ${role.stepLimit} model steps without reporting`)
  }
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

/**
 * Record each admitted prompt message so delivery can prove host-observed admission, and start the
 * role's new turn with its full step limit.
 */
function registerAdmissions(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("prompt", (event) => {
    registry.prompts.get(event.sessionID)?.observed.add(event.messageID)
    const role = registry.sessions.get(event.sessionID)
    if (role) {
      role.steps = 0
      role.lastActivityAt = Date.now()
    }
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
