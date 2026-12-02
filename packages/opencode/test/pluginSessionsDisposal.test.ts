import { afterEach, expect, test } from "bun:test"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { pluginSessions } from "../src/pluginSessions.ts"
import { pluginSessionsFixture, roleCheckout } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const committedCheckout = () => roleCheckout(cleanups)
const fixture = () => pluginSessionsFixture(cleanups)

interface RegistryView {
  sessions: Map<string, { owner: symbol }>
  prompts: Map<string, unknown>
}

function registryView(): RegistryView {
  const host = globalThis as typeof globalThis & Record<symbol, RegistryView | undefined>
  const registry = host[Symbol.for("opencode-makina.role-shell-environments")]
  if (!registry) {
    throw new Error("session environment registry is not initialized")
  }
  return registry
}

function disposalContext(log: string[], toolFailure?: Error): PluginContext {
  const handle = (name: string) => ({
    dispose: () => {
      log.push(name)
      return Promise.resolve()
    },
  })
  return {
    session: {
      hook: (name: "context" | "prompt") =>
        Promise.resolve(handle({ context: "holds", prompt: "admissions" }[name])),
      prompt: () => Promise.resolve(),
    },
    shell: { hook: () => Promise.resolve(handle("shell")) },
    tool: {
      transform: () =>
        Promise.resolve({
          dispose: () => {
            log.push("tools")
            if (toolFailure) {
              return Promise.reject(toolFailure)
            }
            return Promise.resolve()
          },
        }),
      hook: () => Promise.resolve(handle("execute check")),
    },
  } as unknown as PluginContext
}

test("a rejected tool disposal still releases every hook and purges only this adapter's environments", async () => {
  const log: string[] = []
  const owned = await pluginSessions(disposalContext(log, new Error("tool disposal failed")))
  const other = await pluginSessions(disposalContext([]))
  cleanups.push(other.dispose)
  const variables = { [TMPDIR_KEY]: "/scratch/owned" }
  const checkout = await committedCheckout()
  await owned.api.environment?.({ [SESSION_ID_FIELD]: "owned-role", variables, checkout })
  await owned.api.prompt({ [SESSION_ID_FIELD]: "owned-role", text: "work", id: "admission" })
  await other.api.environment?.({ [SESSION_ID_FIELD]: "other-role", variables, checkout })
  await other.api.prompt({ [SESSION_ID_FIELD]: "other-role", text: "work", id: "admission" })
  const registry = registryView()
  expect(registry.prompts.has("owned-role")).toBe(true)

  const failure = await owned.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).message).toContain("tool disposal failed")
  expect(log).toEqual(["execute check", "tools", "holds", "admissions", "shell"])
  expect(registry.sessions.has("owned-role")).toBe(false)
  expect(registry.prompts.has("owned-role")).toBe(false)
  expect(registry.sessions.has("other-role")).toBe(true)
  expect(registry.prompts.has("other-role")).toBe(true)

  await other.dispose()
  expect(registry.sessions.has("other-role")).toBe(false)
  expect(registry.prompts.has("other-role")).toBe(false)
})

test("a failed registration cleanup names the registration failure and keeps the cleanup failure", async () => {
  const context = {
    session: {
      hook: () =>
        Promise.resolve({ dispose: () => Promise.reject(new Error("admission release failed")) }),
    },
    shell: { hook: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
    tool: { transform: () => Promise.reject(new Error("tool registration failed")) },
  } as unknown as PluginContext
  const failure = await pluginSessions(context).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.message).toBe("tool registration failed")
  expect(errorMessage(aggregate.errors[1])).toContain("admission release failed")
})

test("a failed admission-hook cleanup names the registration failure and keeps the cleanup failure", async () => {
  const registration = new Error("admission hook unavailable")
  const context = {
    shell: {
      hook: () =>
        Promise.resolve({ dispose: () => Promise.reject(new Error("shell release failed")) }),
    },
    session: { hook: () => Promise.reject(registration) },
  } as unknown as PluginContext
  const failure = await pluginSessions(context).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.message).toBe("admission hook unavailable")
  expect(aggregate.cause).toBe(registration)
  expect(aggregate.errors).toHaveLength(2)
  expect(aggregate.errors[0]).toBe(registration)
  expect(errorMessage(aggregate.errors[1])).toContain("shell release failed")
})

test("the verification tool registers under the shared makina namespace", async () => {
  const { namespaces, tools } = await fixture()
  expect(namespaces).toEqual([MAKINA_TOOL_NAMESPACE])
  expect(MAKINA_TOOL_NAMESPACE).toEqual({
    name: "makina",
    description: "Makina plan factory tooling",
  })
  const options = tools.get("verify")?.options as { namespace?: string } | undefined
  expect(options?.namespace).toBe(MAKINA_TOOL_NAMESPACE.name)
})

test("failed hold-hook registration disposes the admission and shell hooks", async () => {
  const log: string[] = []
  const handle = (name: string) => ({
    dispose: () => {
      log.push(name)
      return Promise.resolve()
    },
  })
  const context = {
    shell: { hook: () => Promise.resolve(handle("shell")) },
    session: {
      hook: (name: string) => {
        if (name === "context") {
          return Promise.reject(new Error("context hook unavailable"))
        }
        return Promise.resolve(handle("admissions"))
      },
    },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("context hook unavailable")
  expect(log).toEqual(["admissions", "shell"])
})
