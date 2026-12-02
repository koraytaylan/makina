/** Plugin session fixtures: committed role checkouts and a native-shaped host with the session adapter installed. */
import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { spawnSession } from "@makina/core/roleSpawn.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import type { SessionApi, SpawnOptions } from "@makina/core/sessions.ts"
import { initTestRepository, removeFixtures } from "@makina/core/test/execution.ts"
import type { Gate, PermissionRule } from "@makina/core/types.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { pluginSessions } from "../src/pluginSessions.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

/** A committed Git checkout, the kind of directory every factory role works in; removed by `cleanups`. */
async function roleCheckout(cleanups: Array<() => Promise<void>>): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-role-checkout-"))
  cleanups.push(() => removeFixtures([root]))
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: empty checkout"])
  return root
}

/** Spawns an unrestricted architect in a directory with given permissions and a spawn scope. */
function scopedSpawner(api: SessionApi, children: string[]) {
  return (
    directory: string,
    permissions: PermissionRule[],
    scope: Pick<SpawnOptions, "toolchains" | "readable">,
  ): Promise<string> =>
    spawnFixtureRole(api, children, {
      directory,
      permissions,
      verification: [],
      unrestrictedVerification: true,
      ...scope,
    })
}

/** Spawn one fixture role under the `parent` session, recording it in `children` for cleanup. */
async function spawnFixtureRole(
  api: SessionApi,
  children: string[],
  options: Omit<SpawnOptions, "parentID" | "title" | "model">,
): Promise<string> {
  const id = await spawnSession(api, {
    ...Object.fromEntries([["parentID", "parent"]]),
    title: "Role environment regression",
    model: "test/main",
    ...options,
  } as SpawnOptions)
  children.push(id)
  return id
}

/** A tool-hook domain that records each registered callback by hook name, until it is disposed. */
function toolHookRecorder() {
  const hooks = new Map<string, Set<(event: unknown) => Promise<void> | void>>()
  return {
    hook: (name: string, callback: (event: unknown) => Promise<void> | void) => {
      const callbacks = hooks.get(name) ?? new Set()
      callbacks.add(callback)
      hooks.set(name, callbacks)
      return Promise.resolve({
        dispose: () => {
          callbacks.delete(callback)
          return Promise.resolve()
        },
      })
    },
    /** Run every registered `name` hook on `event` in order, as the host does around a tool call. */
    fire: (name: string, event: unknown) =>
      forEachSequentially(hooks.get(name) ?? [], async (callback) => {
        await callback(event)
      }),
  }
}

/**
 * A native-shaped plugin host over the repair session harness with the makina
 * session adapter installed, in a committed checkout; `spawn` starts a role
 * session there or in another directory. Everything is disposed by `cleanups`.
 */
async function pluginSessionsFixture(cleanups: Array<() => Promise<void>>) {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-native-plugin-"))
  // Roles verify in a Git checkout, whose state the checked sweep guards.
  await initTestRepository(root)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "test: empty checkout"])
  const native = repairSessionHarness(root)
  const tools = new Map<string, Info>()
  const namespaces: unknown[] = []
  const toolHooks = toolHookRecorder()
  const context = {
    session: native.native,
    tool: {
      hook: toolHooks.hook,
      transform: (callback: (editor: unknown) => void) => {
        callback({
          namespace: (info: unknown) => namespaces.push(info),
          add: (tool: Info) => tools.set(tool.name, tool),
        })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as PluginContext
  const hooks = withPluginHooks(context)
  const isolated = await pluginSessions(hooks.context)
  const children: string[] = []
  cleanups.push(async () => {
    await Promise.all(children.map((id) => finishRoleSession(isolated.api, "parent", id)))
    await isolated.dispose()
    await removeFixtures([root])
  })
  return {
    root,
    native,
    hooks,
    isolated,
    tools,
    namespaces,
    fireToolHook: toolHooks.fire,
    spawn: async (
      directory = root,
      verification?: Gate[],
      unrestrictedVerification = false,
      permissions: PermissionRule[] = [],
    ) => {
      await mkdir(directory, { recursive: true })
      return spawnFixtureRole(isolated.api, children, {
        directory,
        permissions,
        verification,
        unrestrictedVerification,
      })
    },
    spawnScoped: scopedSpawner(isolated.api, children),
  }
}

type ContextCallback = (event: unknown) => Promise<void> | undefined

/** An adapter over a host whose `context` hook callbacks the test invokes as the host's step would. */
async function holdingAdapter(observe?: (name: string, callback: ContextCallback) => void) {
  const contexts: ContextCallback[] = []
  const context = {
    session: {
      hook: (name: string, callback: ContextCallback) => {
        observe?.(name, callback)
        if (name === "context") {
          contexts.push(callback)
        }
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    shell: { hook: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
    tool: {
      transform: () => Promise.resolve({ dispose: () => Promise.resolve() }),
      hook: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    },
  } as unknown as PluginContext
  const adapter = await pluginSessions(context)
  const step = (sessionId: string, messages: unknown[] = []) =>
    contexts.map((callback) => callback({ [SESSION_ID_FIELD]: sessionId, messages }))
  return { adapter, step }
}

export type { ContextCallback }
export { holdingAdapter, pluginSessionsFixture, roleCheckout }
