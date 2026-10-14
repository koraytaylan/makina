import { AsyncLocalStorage } from "node:async_hooks"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { runGates } from "./gates.ts"
import type { SessionApi } from "./sessions.ts"
import { roleVerification, verificationShellRestricted } from "./verification.ts"

interface RoleEnvironment {
  owner: symbol
  variables: Record<string, string>
}

interface EnvironmentRegistry {
  sessions: Map<string, RoleEnvironment>
  execution: AsyncLocalStorage<Record<string, string> | undefined>
}

const REGISTRY_KEY = Symbol.for("opencode-makina.role-shell-environments")

function environmentRegistry(): EnvironmentRegistry {
  const host = globalThis as typeof globalThis & Record<symbol, EnvironmentRegistry | undefined>
  const registry = host[REGISTRY_KEY] ?? { sessions: new Map(), execution: new AsyncLocalStorage() }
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
  try {
    const tools = await context.tool.transform((editor) => {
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
          if (name !== undefined && typeof name !== "string")
            throw new Error("name must be a string")
          const policy = roleVerification(execution.sessionID, name)
          if (name === undefined) return { content: JSON.stringify(policy.gates) }
          const results = await runGates(
            policy.gates,
            policy.directory,
            () => undefined,
            execution.signal,
          )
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
    return {
      api: sessionAdapter(context.session, registry, owner),
      dispose: async () => {
        await tools.dispose()
        await shell.dispose()
      },
    }
  } catch (error) {
    await shell.dispose()
    throw error
  }
}

function sessionAdapter(
  native: PluginContext["session"],
  registry: EnvironmentRegistry,
  owner: symbol,
): SessionApi {
  return new Proxy(native, {
    get(target, key) {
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
          if (registry.sessions.get(input.sessionID)?.owner === owner)
            registry.sessions.delete(input.sessionID)
          return Promise.resolve()
        }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
