import { STOP_PLAN_DESCRIPTION } from "@makina/core/commandText.ts"
import { MESSAGE_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "@makina/core/pluginContract.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION } from "@makina/core/verification.ts"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import type { Info } from "@opencode/plugin/promise/tool"
import {
  nativePatch,
  nativeRead,
  nativeShell,
  nativeShellRunner,
  nativeToolDomain,
  nativeWrite,
  type ReachedCall,
  recordingNatives,
  roleToolContext,
  type ShellCallback,
  type ShellEnvironment,
} from "./pluginNativeTools.ts"

/**
 * The host's own tools that only record what reaches them: none writes a file or starts anything. Every action
 * past a role's session is among them, so each is a tool the adapter can be seen to refuse.
 */
const RECORDING_NATIVE_TOOLS = [
  "edit",
  "glob",
  ...ACTIONS_PAST_THE_ROLE_SESSION,
  "opencode_worktree_remove",
]

type HookCallback = (event: never) => Promise<void> | void
type ContextCallback = (event: SessionContext) => Promise<void> | void

/**
 * Host steps: each admitted prompt runs the `context` callbacks before its model
 * request and stays executing until they settle or the session is interrupted.
 */
function nativeSteps(contexts: Set<ContextCallback>) {
  const steps = new Map<string, { ended: Promise<void>; end: () => void }>()
  const run = (sessionId: string, text: string): void => {
    const { promise: ended, resolve: end } = Promise.withResolvers<void>()
    const current = { ended, end }
    steps.set(sessionId, current)
    const event = {
      [SESSION_ID_FIELD]: sessionId,
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    } as unknown as SessionContext
    Promise.allSettled([...contexts].map(async (callback) => callback(event))).then(() => {
      end()
      if (steps.get(sessionId) === current) {
        steps.delete(sessionId)
      }
    })
  }
  return {
    run,
    ended: (sessionId: string) => steps.get(sessionId)?.ended,
    interrupt: (sessionId: string) => steps.get(sessionId)?.end(),
  }
}

/** Adds a hook callback to the context set when its name is `context`, else to the admission set; returns its disposer. */
function registerNativeHook(
  admissions: Set<HookCallback>,
  contexts: Set<HookCallback>,
  name: string,
  callback: HookCallback,
) {
  let callbacks = admissions
  if (name === "context") {
    callbacks = contexts
  }
  callbacks.add(callback)
  return Promise.resolve({
    dispose: () => {
      callbacks.delete(callback)
      return Promise.resolve()
    },
  })
}

/**
 * Native-shaped session hooks: `prompt` admissions and the `context` hook of each
 * admitted prompt's step; `wait` returns only after that step ends, as the host's would.
 */
function nativeAdmissions(native: PluginContext["session"]) {
  const admissions = new Set<(event: SessionPrompt) => Promise<void> | void>()
  const contexts = new Set<ContextCallback>()
  const steps = nativeSteps(contexts)
  const admit = async (sessionId: string, messageId: string) => {
    const event = {
      [SESSION_ID_FIELD]: sessionId,
      [MESSAGE_ID_KEY]: messageId,
      prompt: { text: "native admission" },
      delivery: "steer",
    } as SessionPrompt
    await Promise.all([...admissions].map((callback) => callback(event)))
  }
  const register = (name: string, callback: HookCallback) =>
    registerNativeHook(
      admissions as Set<HookCallback>,
      contexts as Set<HookCallback>,
      name,
      callback,
    )
  const session = new Proxy(native, {
    get(target, key) {
      if (key === "hook") {
        return target.hook?.bind(target) ?? register
      }
      if (key === "prompt" && !target.hook) {
        return async (
          input: Parameters<PluginContext["session"]["prompt"]>[0],
          options?: { signal?: AbortSignal },
        ) => {
          await admit(input.sessionID, input.id ?? `msg_${crypto.randomUUID()}`)
          const admitted = await target.prompt(input, options)
          steps.run(input.sessionID, input.text ?? "")
          return admitted
        }
      }
      if (key === "wait" && !target.hook) {
        return async (
          input: { [SESSION_ID_FIELD]: string },
          options?: { signal?: AbortSignal },
        ) => {
          await steps.ended(input.sessionID)
          return target.wait(input as never, options)
        }
      }
      if (key === "interrupt" && !target.hook) {
        return (
          input: { [SESSION_ID_FIELD]: string; resume: boolean },
          options?: { signal?: AbortSignal },
        ) => {
          steps.interrupt(input.sessionID)
          return target.interrupt(input as never, options)
        }
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  })
  return { session, admit }
}

/**
 * A fake plugin context over the caller's own members (`session`, `model`, `location`)
 * whose tool and command editors capture every registration by name and record each
 * declared tool namespace in order; wrap it in {@link withPluginHooks} before setup.
 */
function pluginRegistry<T extends { name: string } = Info>(base: Record<string, unknown>) {
  const tools = new Map<string, T>()
  const commands = new Map<string, CommandDefinition>()
  const namespaces: unknown[] = []
  const context = {
    ...base,
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: (info: unknown) => {
            namespaces.push(info)
          },
          add: (definition: T) => tools.set(definition.name, definition),
        }),
      hook: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          add: (definition: CommandDefinition) => commands.set(definition.name, definition),
        }),
    },
  } as unknown as PluginContext
  return { context, tools, commands, namespaces }
}

/**
 * A minimal core host over `api` that can neither move a session nor keep a
 * location loaded; it records every tool and command registration in order.
 */
function makinaHost(api: SessionApi, directory: string) {
  const registrations: string[] = []
  const tools = new Map<string, MakinaTool>()
  const commands = new Map<string, MakinaCommand>()
  const dispose = () => Promise.resolve()
  const host: MakinaHost = {
    sessions: { api, dispose },
    directory,
    modelExists: () => Promise.resolve(true),
    stopPlanDescription: STOP_PLAN_DESCRIPTION,
    registerTools: (definitions) => {
      for (const tool of definitions) {
        registrations.push(`tool ${tool.name}`)
        tools.set(tool.name, tool)
      }
      const names = definitions.map((tool) => tool.name)
      return Promise.resolve({
        dispose: () => {
          for (const name of names) {
            tools.delete(name)
          }
          return Promise.resolve()
        },
      })
    },
    registerCommands: (definitions) => {
      for (const command of definitions) {
        registrations.push(`command ${command.name}`)
        commands.set(command.name, command)
      }
      return Promise.resolve()
    },
  }
  return { host, registrations, tools, commands }
}

/** The native tool fixture registered under `id`. */
function nativeTool<T>(natives: Record<string, T>, id: string): T {
  const native = natives[id]
  if (native === undefined) {
    throw new Error(`no native tool fixture is registered as ${id}`)
  }
  return native
}

/** A native-shaped plugin host: environment changes must flow through public hooks and a real shell. */
function withPluginHooks(context: PluginContext) {
  const callbacks = new Set<ShellCallback>()
  const { session, admit } = nativeAdmissions(context.session)
  const environments: ShellEnvironment[] = []
  const shellTool = nativeShell(callbacks, environments)
  const writeTool = nativeWrite()
  const readTool = nativeRead()
  const reached: ReachedCall[] = []
  const natives = {
    shell: shellTool,
    write: writeTool,
    read: readTool,
    patch: nativePatch(),
    ...recordingNatives(RECORDING_NATIVE_TOOLS, reached),
  }
  const nativeContext = new Proxy(context, {
    get(target, key) {
      if (key === "session") {
        return session
      }
      if (key === "shell") {
        return {
          hook: (
            _name: "create.before",
            callback: (event: ShellCreateBefore) => Promise<void> | void,
          ) => {
            callbacks.add(callback)
            return Promise.resolve({
              dispose: () => {
                callbacks.delete(callback)
                return Promise.resolve()
              },
            })
          },
        }
      }
      if (key === "tool") {
        return nativeToolDomain(target.tool, natives)
      }
      return Reflect.get(target, key, target)
    },
  })
  return {
    context: nativeContext,
    environments,
    admit,
    shell: nativeShellRunner(shellTool),
    /** Write through the native file tool as the role session `sessionId` would. */
    write: (sessionId: string, path: string, content: string) =>
      writeTool.execute({ path, content }, roleToolContext(sessionId)),
    /** Read through the native file tool as the role session `sessionId` would. */
    read: (sessionId: string, path: string) =>
      readTool.execute({ path }, roleToolContext(sessionId)),
    /** Call the native tool `id` with `input` as the session `sessionId` would; a wrapper's throw rejects the call. */
    tool: (sessionId: string, id: string, input: unknown) =>
      Promise.resolve().then(() =>
        nativeTool(natives, id).execute(input, roleToolContext(sessionId)),
      ),
    /** Every call that reached a recording native tool, in order. */
    reached,
  }
}

export { makinaHost, pluginRegistry, withPluginHooks }
