/** The native shell, write and read tool fixtures and the tool domain a plugin's transforms reach them through. */
import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import process from "node:process"
import { CARGO_TARGET_DIR_KEY, SESSION_ID_FIELD, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"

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

export type { ShellCallback, ShellEnvironment }
export {
  nativeRead,
  nativeShell,
  nativeShellRunner,
  nativeToolDomain,
  nativeWrite,
  roleToolContext,
}
