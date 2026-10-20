import { AsyncLocalStorage } from "node:async_hooks"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { disposeInOrder } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import { runGates } from "./gates.ts"
import { ignoreMessage } from "./noop.ts"
import type { SessionApi } from "./sessions.ts"
import { roleVerification, verificationShellRestricted } from "./verification.ts"

interface RoleEnvironment {
  owner: symbol
  variables: Record<string, string>
}

interface EnvironmentRegistry {
  sessions: Map<string, RoleEnvironment>
  execution: AsyncLocalStorage<Record<string, string> | undefined>
  prompts: Map<string, { requestID?: string; observed: Set<string> }>
}

const REGISTRY_KEY = Symbol.for("opencode-makina.role-shell-environments")
/** Owner named in the aggregated failure of session adapter teardown. */
const ADAPTER_CLEANUP_LABEL = "makina session adapter"

function environmentRegistry(): EnvironmentRegistry {
  const host = globalThis as typeof globalThis & Record<symbol, EnvironmentRegistry | undefined>
  const registry = host[REGISTRY_KEY] ?? {
    sessions: new Map(),
    execution: new AsyncLocalStorage(),
    prompts: new Map(),
  }
  registry.prompts ??= new Map()
  host[REGISTRY_KEY] = registry
  return registry
}

/** Adapt native sessions using supported tool/shell hooks; native SessionDomain has no environment setter. */
export async function pluginSessions(context: PluginContext): Promise<{
  api: SessionApi
  dispose: () => Promise<void>
}> {
  const registry = environmentRegistry()
  const owner = Symbol("makina-plugin-session-owner")
  const shell = await context.shell.hook("create.before", (event) => {
    const variables = registry.execution.getStore()
    if (variables) Object.assign(event.env, variables)
  })
  let admissions: Awaited<ReturnType<typeof registerAdmissions>>
  try {
    admissions = await registerAdmissions(context, registry)
  } catch (error) {
    return failRegistration(error, [() => shell.dispose()])
  }
  try {
    const tools = await registerTools(context, registry)
    return {
      api: sessionAdapter(context, registry, owner),
      dispose: () =>
        disposeInOrder(
          [
            () => tools.dispose(),
            () => admissions.dispose(),
            () => shell.dispose(),
            () => purgeOwnedEnvironments(registry, owner),
          ],
          ADAPTER_CLEANUP_LABEL,
        ),
    }
  } catch (error) {
    return failRegistration(error, [() => admissions.dispose(), () => shell.dispose()])
  }
}

/**
 * Release the hooks registered before a failed registration step, in order,
 * then rethrow the registration failure. When the release also fails, an
 * AggregateError names the registration failure first and keeps the leaked-hook
 * failures, so neither cause is lost.
 * @throws {unknown} Always: the registration failure, or both failures aggregated.
 */
async function failRegistration(
  error: unknown,
  steps: Array<() => Promise<void>>,
): Promise<never> {
  try {
    await disposeInOrder(steps, ADAPTER_CLEANUP_LABEL)
  } catch (cleanup) {
    throw new AggregateError([error, cleanup], errorMessage(error), { cause: error })
  }
  throw error
}

/** Register the makina verification tool and the role-scoped shell wrapper. */
function registerTools(context: PluginContext, registry: EnvironmentRegistry) {
  return context.tool.transform((editor) => {
    editor.namespace({ name: "makina", description: "Makina plan factory tooling" })
    editor.add({
      name: "verify",
      description:
        "List approved checks or run one by name after related edits; workers can request only lightweight task checks, while architects may request any configured gate; identical declared inputs reuse host evidence.",
      input: {
        type: "object",
        properties: { name: { type: "string" } },
        additionalProperties: false,
      },
      options: { namespace: "makina", permission: "makina_verify" },
      execute: async (raw, execution) => {
        const { name } = (raw ?? {}) as { name?: unknown }
        if (name !== undefined && typeof name !== "string") throw new Error("name must be a string")
        const policy = roleVerification(execution.sessionID, name)
        if (name === undefined) return { content: JSON.stringify(policy.gates) }
        const results = await runGates(policy.gates, policy.directory, ignoreMessage, {
          signal: execution.signal,
        })
        return { content: JSON.stringify(results) }
      },
    })
    editor.update("shell", (tool) => {
      const execute = tool.execute
      tool.execute = (input, execution) => {
        if (verificationShellRestricted(execution.sessionID))
          throw new Error(
            "factory workers cannot run raw shell; use makina_verify for an approved lightweight check",
          )
        return registry.execution.run(registry.sessions.get(execution.sessionID)?.variables, () =>
          execute(input, execution),
        )
      }
    })
  })
}

/**
 * Remove every environment and admission record this adapter owns from the
 * process-global registry; a reloaded instance cannot clear another owner's
 * entries, so stale variables (such as a disposed TMPDIR) would otherwise
 * outlive the adapter. Other owners' entries stay untouched.
 */
function purgeOwnedEnvironments(registry: EnvironmentRegistry, owner: symbol): Promise<void> {
  for (const [sessionId, environment] of registry.sessions) {
    if (environment.owner !== owner) continue
    registry.sessions.delete(sessionId)
    registry.prompts.delete(sessionId)
  }
  return Promise.resolve()
}

/** Record each admitted prompt message so delivery can prove host-observed admission. */
function registerAdmissions(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("prompt", (event) => {
    registry.prompts.get(event.sessionID)?.observed.add(event.messageID)
  })
}

function sessionAdapter(
  context: PluginContext,
  registry: EnvironmentRegistry,
  owner: symbol,
): SessionApi {
  return new Proxy(context.session, {
    get(target, key) {
      if (key === "ownsCompactedTurn")
        return (input: { sessionID: string; promptID: string }) => {
          const admission = registry.prompts.get(input.sessionID)
          return (
            registry.sessions.has(input.sessionID) &&
            admission?.observed.size === 1 &&
            admission.observed.has(input.promptID)
          )
        }
      if (key === "prompt")
        return (input: Parameters<SessionApi["prompt"]>[0], options?: { signal?: AbortSignal }) => {
          if (
            registry.sessions.has(input.sessionID) &&
            registry.prompts.get(input.sessionID)?.requestID !== input.id
          )
            registry.prompts.set(input.sessionID, { requestID: input.id, observed: new Set() })
          return target.prompt(input, options)
        }
      if (key === "environment")
        return (
          input: { sessionID: string; variables: Record<string, string> },
          options?: { signal?: AbortSignal },
        ) => {
          options?.signal?.throwIfAborted()
          registry.sessions.set(input.sessionID, { owner, variables: { ...input.variables } })
          return Promise.resolve()
        }
      if (key === "clearEnvironment")
        return (input: { sessionID: string }) => {
          if (registry.sessions.get(input.sessionID)?.owner === owner) {
            registry.sessions.delete(input.sessionID)
            registry.prompts.delete(input.sessionID)
          }
          return Promise.resolve()
        }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
