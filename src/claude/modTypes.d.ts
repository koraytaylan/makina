/**
 * Hand-declared subset of the Claude Code function-hook API that the makina mod
 * uses. The mod is loaded by Claude's own loader, so it cannot import an npm
 * package; this file carries the declarations instead. Only the members the mod
 * calls are declared, and each one matches the documented shape the Phase 1
 * spikes confirmed on Claude Code 2.1.312.
 */

/** Events the mod hooks, keyed by name. */
export interface ModEvents {
  readonly "session.start": ModSessionStart
  readonly "session.end": ModSessionEnd
  readonly "tool.call": ModToolCall
}

/** session.start input: the session's launch directory and interactivity. */
export interface ModSessionStart {
  readonly cwd: string
  readonly isInteractive: boolean
}

/** session.end input: why the session ended. */
export interface ModSessionEnd {
  readonly reason: string
}

/** tool.call input: the tool's full MCP name, as Claude Code reports it. */
export interface ModToolCall {
  readonly tool: string
}

/** A timer returned by `$.clock.after`; cancelling after it fired is a no-op. */
export interface ModTimer {
  cancel: () => void
}

/** Clock services: `after` schedules a callback, `sleep` resolves after a delay. */
export interface ModClock {
  after: (ms: number, fn: () => void) => ModTimer
  sleep: (ms: number) => Promise<void>
}

/** Plugin identity: the manifest name and the plugin's own folder. */
export interface ModPlugin {
  readonly name: string
  readonly root: string
}

/** MCP services: `call` invokes a tool on a plugin-shipped server and resolves with its MCP result. */
export interface ModMcp {
  call: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
}

/** UI services: `log` writes a line without starting a model turn. */
export interface ModUi {
  log: (text: string, options: { readonly to: "transcript" | "debug" }) => void
}

/** Filesystem services on absolute paths. */
export interface ModFs {
  read: (path: string) => Promise<string>
}

/** The `$` object every hook receives; the mod uses only these members. */
export interface ModHookContext {
  readonly plugin: ModPlugin
  readonly clock: ModClock
  readonly mcp: ModMcp
  readonly ui: ModUi
  readonly fs: ModFs
}

/** Who issued a tool call: the plugin that owns the tool, or the core engine for model calls. */
export interface ModOrigin {
  readonly plugin: string
  readonly tier?: string
}

/** Continues the hook chain; `origin` is present on tool.call only. */
export type ModNext<E> = ((event: E) => Promise<unknown>) & { readonly origin?: ModOrigin }

/** A hook body: it receives `$`, the event, and `next` to continue the hook chain. */
export type ModHandler<E> = ($: ModHookContext, event: E, next: ModNext<E>) => Promise<unknown>

/** Registers a handler for one hooked event. */
export type ModOn = <K extends keyof ModEvents>(event: K, handler: ModHandler<ModEvents[K]>) => void

/** The module's exported `register` function, called once per mod load. */
export type Register = (on: ModOn) => void
