import { execFile } from "node:child_process"
import process from "node:process"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"

const SHELL_TIMEOUT_MS = 10_000
type MutableTool = { -readonly [Key in keyof Info]: Info[Key] }

type ShellCallback = (event: ShellCreateBefore) => Promise<void> | void
interface ShellEnvironment {
  variables: Record<string, string | undefined>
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
        env: { ...process.env },
      }
      await Promise.resolve()
      await Promise.all([...callbacks].map((callback) => callback(event)))
      environments.push({
        variables: { TMPDIR: event.env.TMPDIR, CARGO_TARGET_DIR: event.env.CARGO_TARGET_DIR },
      })
      return { content: await executeShell(event) }
    },
  }
}

function nativeAdmissions(native: PluginContext["session"]) {
  const admissions = new Set<(event: SessionPrompt) => Promise<void> | void>()
  const admit = async (sessionId: string, messageId: string) => {
    const event = {
      sessionID: sessionId,
      messageID: messageId,
      prompt: { text: "native admission" },
      delivery: "steer",
    } as SessionPrompt
    await Promise.all([...admissions].map((callback) => callback(event)))
  }
  const session = new Proxy(native, {
    get(target, key) {
      if (key === "hook")
        return (
          target.hook?.bind(target) ??
          ((_name: string, callback: (event: SessionPrompt) => Promise<void> | void) => {
            admissions.add(callback)
            return Promise.resolve({
              dispose: () => {
                admissions.delete(callback)
                return Promise.resolve()
              },
            })
          })
        )
      if (key === "prompt" && !target.hook)
        return async (
          input: Parameters<PluginContext["session"]["prompt"]>[0],
          options?: { signal?: AbortSignal },
        ) => {
          await admit(input.sessionID, input.id ?? `msg_${crypto.randomUUID()}`)
          return target.prompt(input, options)
        }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return { session, admit }
}

/**
 * A fake plugin context over the caller's own members (`session`, `model`, `location`)
 * whose tool and command editors capture every registration by name and record each
 * declared tool namespace in order; wrap it in {@link withPluginHooks} before setup.
 */
export function pluginRegistry<T extends { name: string } = Info>(base: Record<string, unknown>) {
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

/** A native-shaped plugin host: environment changes must flow through public hooks and a real shell. */
export function withPluginHooks(context: PluginContext) {
  const callbacks = new Set<ShellCallback>()
  const { session, admit } = nativeAdmissions(context.session)
  const environments: ShellEnvironment[] = []
  const shellTool = nativeShell(callbacks, environments)
  const nativeContext = new Proxy(context, {
    get(target, key) {
      if (key === "session") return session
      if (key === "shell")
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
      if (key === "tool")
        return {
          ...target.tool,
          transform: async (callback: (editor: ToolEditor) => void) => {
            const previous = shellTool.execute
            const registration = await target.tool.transform((editor) =>
              callback(
                new Proxy(editor, {
                  get(original, property) {
                    if (property === "update")
                      return (id: string, update: (info: Info) => void) => {
                        if (id === "shell") update(shellTool)
                      }
                    return Reflect.get(original, property, original)
                  },
                }),
              ),
            )
            return {
              dispose: async () => {
                shellTool.execute = previous
                await registration?.dispose()
              },
            }
          },
        }
      return Reflect.get(target, key, target)
    },
  })
  return {
    context: nativeContext,
    environments,
    admit,
    shell: async (sessionId: string, command: string, workdir?: string) => {
      const result = await shellTool.execute({ command, workdir }, {
        sessionID: sessionId,
        signal: new AbortController().signal,
      } as ToolContext)
      if (typeof result.content !== "string")
        throw new Error("native shell returned non-text output")
      return { ...result, content: result.content }
    },
  }
}

function executeShell(event: ShellCreateBefore): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      event.shell,
      ["-c", event.command],
      { cwd: event.cwd, env: event.env, timeout: event.timeout },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}
