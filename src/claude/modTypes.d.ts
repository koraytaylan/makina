/**
 * Hand-declared subset of the Claude Code function-hook API that the makina mod
 * uses. The mod is loaded by Claude's own loader, so it cannot import an npm
 * package; this file carries the declarations instead. Only the members the mod
 * calls are declared, and each one matches the documented shape the Phase 1
 * spikes confirmed on Claude Code 2.1.312.
 */

/** Events the mod hooks, keyed by name. */
interface ModEvents {
  readonly "session.start": ModSessionStart
  readonly "session.end": ModSessionEnd
  readonly "tool.call": ModToolCall
  readonly "turn.start": ModTurnStart
  readonly "turn.step": ModTurnStep
  readonly "command.run": ModCommandRun
}

/** session.start input: the session's launch directory and interactivity. */
interface ModSessionStart {
  readonly cwd: string
  readonly isInteractive: boolean
}

/** session.end input: why the session ended. */
interface ModSessionEnd {
  readonly reason: string
}

/** tool.call input: the tool's full MCP name, as Claude Code reports it. */
interface ModToolCall {
  readonly tool: string
}

/** turn.start input: the id of the model turn that starts. */
interface ModTurnStart {
  readonly turnId: string
}

/** command.run input: the raw argument text typed after the command name. */
interface ModCommandRun {
  readonly args: string
}

/** turn.step input: the effort the step runs at, as Claude reports it. */
interface ModTurnStep {
  readonly effort: string | number
}

/** A timer returned by `$.clock.after`; cancelling after it fired is a no-op. */
interface ModTimer {
  cancel: () => void
}

/** Clock services: `after` schedules a callback once; `every` calls it each period until its timer is cancelled. */
interface ModClock {
  after: (ms: number, fn: () => void) => ModTimer
  every: (ms: number, fn: () => void) => ModTimer
}

/** Plugin identity: the manifest name and the plugin's own folder. */
interface ModPlugin {
  readonly name: string
  readonly root: string
}

/** MCP services: `call` invokes a tool on a plugin-shipped server and resolves with its MCP result. */
interface ModMcp {
  call: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
}

/** UI services: `log` writes a line without starting a model turn; `toast` shows a transient notice; `status` pins the one-line status under the prompt, and `undefined` clears it. */
interface ModUi {
  log: (text: string, options: { readonly to: "transcript" }) => void
  toast: (text: string) => void
  status: (text: string | undefined) => void
}

/** Result of `prompt.submit`: the prompt it submitted, or the reason a hook dropped it. */
type ModSubmitResult = { readonly text: string } | { readonly drop: string }

/** Prompt services: `submit` admits a prompt as the person's next model turn. */
interface ModPrompt {
  submit: (input: { readonly text: string }) => Promise<ModSubmitResult>
}

/** A slash command the plugin registers: its name and help text, and an optional argument hint. */
interface ModCommandSpec {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/** Command services: `register` lists a slash command with Claude Code. */
interface ModCommand {
  readonly register: (spec: ModCommandSpec) => Promise<unknown>
}

/** Turn services: `abort` cancels one model turn by its id. */
interface ModTurn {
  readonly abort: (input: { readonly turnId: string }) => Promise<unknown>
}

/** Session services: `model` reads the main session's model reference in the host grammar. */
interface ModSession {
  model: () => string | Promise<string>
}

/** Filesystem services on absolute paths. */
interface ModFs {
  read: (path: string) => Promise<string>
}

/** Process environment: `get` resolves the variable's value, or undefined when it is unset. */
interface ModEnv {
  readonly get: (name: string) => Promise<string | undefined>
}

/** The `$` object every hook receives; the mod uses only these members. */
interface ModHookContext {
  readonly plugin: ModPlugin
  readonly clock: ModClock
  readonly mcp: ModMcp
  readonly ui: ModUi
  readonly fs: ModFs
  readonly prompt: ModPrompt
  readonly session: ModSession
  readonly env: ModEnv
  readonly command: ModCommand
  readonly turn: ModTurn
}

/** Who issued a tool call: the plugin that owns the tool, or the core engine for model calls. */
interface ModOrigin {
  readonly plugin: string
}

/** Continues the hook chain; `origin` is present on tool.call only. */
type ModNext<E> = ((event: E) => Promise<unknown>) & { readonly origin?: ModOrigin }

/** A hook body: it receives `$`, the event, and `next` to continue the hook chain. */
type ModHandler<E> = ($: ModHookContext, event: E, next: ModNext<E>) => Promise<unknown>

/** Events whose hook streams: the loader requires an async generator that yields the chunks and returns the result. */
type ModStreamEvent = "turn.step"

/** Continues a streaming hook chain; the chunks it yields and its return value come back through `yield*`. */
type ModStreamNext<E> = (event: E) => AsyncGenerator<unknown, unknown, undefined>

/** A streaming hook body, an async generator over the chain's chunks. */
type ModStreamHandler<E> = (
  $: ModHookContext,
  event: E,
  next: ModStreamNext<E>,
) => AsyncGenerator<unknown, unknown, undefined>

/** Registers a handler for one hooked event: a streaming event takes a generator handler, every other a promise handler. */
interface ModOn {
  <K extends Exclude<keyof ModEvents, ModStreamEvent>>(
    event: K,
    handler: ModHandler<ModEvents[K]>,
  ): void
  <K extends ModStreamEvent>(event: K, handler: ModStreamHandler<ModEvents[K]>): void
  /** A command.run handler for one named command: it fires only for that command's invocations. */
  (
    event: "command.run",
    filter: { readonly command: string },
    handler: ModHandler<ModEvents["command.run"]>,
  ): void
}

/** The module's exported `register` function, called once per mod load. */
type Register = (on: ModOn) => void

export type { ModHookContext, ModOn, ModSubmitResult, Register }
