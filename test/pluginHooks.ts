import { execFile } from "node:child_process"
import process from "node:process"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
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

/** A native-shaped plugin host: environment changes must flow through public hooks and a real shell. */
export function withPluginHooks(context: PluginContext) {
  const callbacks = new Set<ShellCallback>()
  const environments: ShellEnvironment[] = []
  const shellTool = nativeShell(callbacks, environments)
  const nativeContext = new Proxy(context, {
    get(target, key) {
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
