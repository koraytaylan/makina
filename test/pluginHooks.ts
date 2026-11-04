import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import process from "node:process"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { STOP_PLAN_DESCRIPTION } from "../src/commandText.ts"
import {
  CARGO_TARGET_DIR_KEY,
  MESSAGE_ID_KEY,
  SESSION_ID_FIELD,
  TMPDIR_KEY,
} from "../src/externalKeys.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "../src/plugin.ts"
import type { SessionApi } from "../src/sessions.ts"

const SHELL_TIMEOUT_MS = 10_000
type MutableTool = { -readonly [Key in keyof Info]: Info[Key] }

type ShellCallback = (event: ShellCreateBefore) => Promise<void> | void
interface ShellEnvironment {
  variables: Record<string, string | undefined>
  /** The tool input that reached the native shell, after any wrapper rewrote it. */
  input: Record<string, unknown>
}

function nativeShell(callbacks: Set<ShellCallback>, environments: ShellEnvironment[]): MutableTool {
  return {
    name: "shell",
    description: "Native shell fixture",
    input: { type: "object" },
    execute: async (raw) => {
      const input = raw as { command: string; workdir?: string }
      const event: ShellCreateBefore = {
        command: input.command,
        cwd: input.workdir ?? process.cwd(),
        timeout: SHELL_TIMEOUT_MS,
        shell: "/bin/bash",
        env: { ...hostEnvironment() },
      }
      await Promise.resolve()
      await Promise.all([...callbacks].map((callback) => callback(event)))
      environments.push({
        variables: {
          [TMPDIR_KEY]: event.env.TMPDIR,
          [CARGO_TARGET_DIR_KEY]: event.env.CARGO_TARGET_DIR,
        },
        input: { ...(raw as Record<string, unknown>) },
      })
      return { content: await executeShell(event) }
    },
  }
}

/** A native `write` file tool: writes `content` to `path`, as the host's file tool does. */
function nativeWrite(): MutableTool {
  return {
    name: "write",
    description: "Native write fixture",
    input: { type: "object" },
    execute: async (raw) => {
      const input = raw as { path: string; content: string }
      await writeFile(input.path, input.content)
      return { content: `wrote ${input.path}` }
    },
  }
}

/** The tool context a native file tool receives for a call by the role session `sessionId`. */
function roleToolContext(sessionId: string): ToolContext {
  return { [SESSION_ID_FIELD]: sessionId } as ToolContext
}

function nativeRead(): MutableTool {
  return {
    name: "read",
    description: "Native read fixture",
    input: { type: "object" },
    execute: async (raw) => {
      const input = raw as { path: string }
      return { content: await readFile(input.path, "utf8") }
    },
  }
}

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

/** Execute `command` through the (possibly wrapped) native shell tool as session `sessionId`. */
function nativeShellRunner(shellTool: MutableTool) {
  return async (
    sessionId: string,
    command: string,
    workdir?: string,
    options: { background?: boolean; timeout?: number } = {},
  ) => {
    const result = await shellTool.execute({ command, workdir, ...options }, {
      [SESSION_ID_FIELD]: sessionId,
      signal: new AbortController().signal,
    } as ToolContext)
    if (typeof result.content !== "string") {
      throw new Error("native shell returned non-text output")
    }
    return { ...result, content: result.content }
  }
}

/**
 * The host tool domain with the native `shell` and `write` tools a transform's
 * `update` reaches; disposing a registration restores their original executes.
 */
function nativeToolDomain(tool: PluginContext["tool"], natives: Record<string, MutableTool>) {
  return {
    ...tool,
    transform: async (callback: (editor: ToolEditor) => void) => {
      const originals = Object.entries(natives).map(([id, native]) => [id, native.execute] as const)
      const registration = await tool.transform((editor) =>
        callback(
          new Proxy(editor, {
            get(original, property) {
              if (property === "update") {
                return (id: string, update: (info: Info) => void) => {
                  const native = natives[id]
                  if (native) {
                    update(native)
                  }
                }
              }
              return Reflect.get(original, property, original)
            },
          }),
        ),
      )
      return {
        dispose: async () => {
          for (const [id, execute] of originals) {
            const native = natives[id]
            if (native) {
              native.execute = execute
            }
          }
          await registration?.dispose()
        },
      }
    },
  }
}

/** A native-shaped plugin host: environment changes must flow through public hooks and a real shell. */
function withPluginHooks(context: PluginContext) {
  const callbacks = new Set<ShellCallback>()
  const { session, admit } = nativeAdmissions(context.session)
  const environments: ShellEnvironment[] = []
  const shellTool = nativeShell(callbacks, environments)
  const writeTool = nativeWrite()
  const readTool = nativeRead()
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
        return nativeToolDomain(target.tool, { shell: shellTool, write: writeTool, read: readTool })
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
  }
}

function executeShell(event: ShellCreateBefore): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      event.shell,
      ["-c", event.command],
      { cwd: event.cwd, env: event.env, timeout: event.timeout },
      (error, stdout) => {
        if (error) {
          reject(error)
        } else {
          resolve(stdout)
        }
      },
    )
  })
}

export { makinaHost, pluginRegistry, withPluginHooks }
