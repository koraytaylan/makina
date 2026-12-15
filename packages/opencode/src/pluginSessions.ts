import { disposeInOrder, failAfterCleanup } from "@makina/core/dispose.ts"
import { PROMPT_ID_KEY, REQUEST_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { withExcludesEnvironment } from "@makina/core/gitConfiguredHooks.ts"
import { withoutServiceSecrets } from "@makina/core/serviceSecrets.ts"
import type { PromptInput } from "@makina/core/sessions.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { registerExecuteCheck } from "./executeCheck.ts"
import type { OpenCodeSessionApi } from "./locationAnchor.ts"
import {
  foreignAdmission,
  holdExecution,
  registerAdmissions,
  registerHolds,
} from "./pluginSessionHolds.ts"
import { neutralSessionMembers, roleEnvironmentMembers } from "./pluginSessionMembers.ts"
import {
  type EnvironmentRegistry,
  environmentRegistry,
  purgeOwnedEnvironments,
} from "./pluginSessionRegistry.ts"
import { registerTools, sandboxedRoleCommand } from "./pluginSessionTools.ts"

/** Owner named in the aggregated failure of session adapter teardown. */
const ADAPTER_CLEANUP_LABEL = "makina session adapter"

function registerShellHook(context: PluginContext, registry: EnvironmentRegistry) {
  return context.shell.hook("create.before", (event) => {
    const role = registry.execution.getStore()
    if (!role) {
      return
    }
    Object.assign(event.env, role.variables)
    // OpenCode spawns the role's shell with exactly this record, which starts as the host's environment.
    event.env = withoutServiceSecrets(event.env)
    if (role.excludesFile !== undefined) {
      event.env = withExcludesEnvironment(event.env, role.excludesFile)
    }
    event.command = sandboxedRoleCommand(role, event.command, event.shell)
  })
}

/** Adapt native sessions using supported tool/shell hooks; native SessionDomain has no environment setter. */
async function pluginSessions(context: PluginContext): Promise<{
  api: OpenCodeSessionApi
  /**
   * Names a held session as a parent of the roles of the runs a conversation started, and
   * returns what forgets it. OpenCode tells a parent of every child's completion and that wakes
   * its model, so a run's roles hang under a run's own anchor, which never sends a request. A
   * conversation with several live runs keeps each one's anchor; a role takes the newest.
   */
  holdRoleParent: (conversationId: string, anchorId: string) => () => void
  dispose: () => Promise<void>
}> {
  const registry = environmentRegistry()
  const owner = Symbol("makina-plugin-session-owner")
  const roleParents = new Map<string, string[]>()
  const shell = await registerShellHook(context, registry)
  let admissions: Awaited<ReturnType<typeof registerAdmissions>>
  try {
    admissions = await registerAdmissions(context, registry)
  } catch (error) {
    return failAfterCleanup(error, [() => shell.dispose()], ADAPTER_CLEANUP_LABEL)
  }
  let holds: Awaited<ReturnType<typeof registerHolds>>
  try {
    holds = await registerHolds(context, registry)
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => admissions.dispose(), () => shell.dispose()],
      ADAPTER_CLEANUP_LABEL,
    )
  }
  try {
    const tools = await registerToolHooks(context, registry)
    return {
      api: sessionAdapter(context, registry, { owner, roleParents }),
      holdRoleParent: (conversationId, anchorId) => {
        roleParents.set(conversationId, [...(roleParents.get(conversationId) ?? []), anchorId])
        return () => {
          const kept = (roleParents.get(conversationId) ?? []).filter((id) => id !== anchorId)
          if (kept.length === 0) {
            roleParents.delete(conversationId)
          } else {
            roleParents.set(conversationId, kept)
          }
        }
      },
      dispose: () =>
        disposeInOrder(
          [
            () => tools.dispose(),
            () => holds.dispose(),
            () => admissions.dispose(),
            () => shell.dispose(),
            () => purgeOwnedEnvironments(registry, owner),
          ],
          ADAPTER_CLEANUP_LABEL,
        ),
    }
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => holds.dispose(), () => admissions.dispose(), () => shell.dispose()],
      ADAPTER_CLEANUP_LABEL,
    )
  }
}

/**
 * The role tool wrappers and the `execute` result check, released together: the check first, then
 * the wrappers. A check that fails to register releases the wrappers before the failure propagates.
 */
async function registerToolHooks(context: PluginContext, registry: EnvironmentRegistry) {
  const tools = await registerTools(context, registry)
  let executeCheck: Awaited<ReturnType<typeof registerExecuteCheck>>
  try {
    executeCheck = await registerExecuteCheck(context, registry)
  } catch (error) {
    return failAfterCleanup(error, [() => tools.dispose()], ADAPTER_CLEANUP_LABEL)
  }
  return {
    dispose: () =>
      disposeInOrder([() => executeCheck.dispose(), () => tools.dispose()], ADAPTER_CLEANUP_LABEL),
  }
}

/**
 * The native session domain with the adapter's capabilities. The neutral and role-environment
 * members are mapped; the other native members pass through unchanged, and `prompt` is
 * asserted, since core forwards attachments solely from this host's own command invocations.
 */
function sessionAdapter(
  context: PluginContext,
  registry: EnvironmentRegistry,
  { owner, roleParents }: { owner: symbol; roleParents: ReadonlyMap<string, readonly string[]> },
): OpenCodeSessionApi {
  const members = new Map<PropertyKey, unknown>([
    ...Object.entries(neutralSessionMembers(context.session)),
    ...Object.entries(roleEnvironmentMembers(registry, owner)),
  ])
  return new Proxy(context.session, {
    get(target, key) {
      if (key === "ownsCompactedTurn") {
        return (input: { [SESSION_ID_FIELD]: string; [PROMPT_ID_KEY]: string }) => {
          const admission = registry.prompts.get(input.sessionID)
          return (
            registry.sessions.has(input.sessionID) &&
            admission?.observed.size === 1 &&
            admission.observed.has(input.promptID)
          )
        }
      }
      if (key === "foreignAdmission") {
        return foreignAdmission(registry)
      }
      if (key === "roleParent") {
        return (sessionId: string) => roleParents.get(sessionId)?.at(-1)
      }
      if (key === "holdExecution") {
        return (input: { [SESSION_ID_FIELD]: string }) =>
          holdExecution(registry, owner, input.sessionID)
      }
      if (key === "prompt") {
        return (input: PromptInput, options?: { signal?: AbortSignal }) => {
          if (
            registry.sessions.has(input.sessionID) &&
            registry.prompts.get(input.sessionID)?.requestID !== input.id
          ) {
            registry.prompts.set(input.sessionID, {
              [REQUEST_ID_KEY]: input.id,
              observed: new Set(),
            })
          }
          return target.prompt(input as Parameters<typeof target.prompt>[0], options)
        }
      }
      if (members.has(key)) {
        return members.get(key)
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  }) as unknown as OpenCodeSessionApi
}

export { pluginSessions }
