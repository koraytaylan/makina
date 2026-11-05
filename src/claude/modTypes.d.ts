/**
 * Hand-declared subset of the Claude Code function-hook API that the makina mod
 * uses. The mod is loaded by Claude's own loader, so it cannot import an npm
 * package; this file carries the declarations instead. Only the members the mod
 * calls are declared, and each one matches the documented shape the Phase 1
 * spikes confirmed on Claude Code 2.1.312.
 */

import type { ClaudeCommandSpec } from "./commandCatalog.ts"

/** Events the mod hooks, keyed by name. */
interface ModEvents {
  readonly "session.start": ModSessionStart
  readonly "session.end": ModSessionEnd
  readonly "tool.call": ModToolCall
  readonly "turn.start": ModTurnStart
  readonly "turn.step": ModTurnStep
  readonly "command.run": ModCommandRun
  readonly "ui.render": ModUiRender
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

/** ui.render input: the surface and component drawn, and the instance's id (a pane's id for a Pane). */
interface ModUiRender {
  readonly surface: string
  readonly component: string
  readonly requestId: string
  /** The component's read-only props; a Pane's `bodyColumns` is the cells across its body. */
  readonly props?: { readonly bodyColumns?: unknown }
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

/**
 * MCP services: `call` invokes a tool on a plugin-shipped server and resolves with its MCP result;
 * `connect` resolves once a server the plugin's manifest lists has joined the session, or says why not.
 */
interface ModMcp {
  call: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
  connect: (
    server: string,
  ) => Promise<
    | { readonly isConnected: true; readonly server: string }
    | { readonly isConnected: false; readonly reason: string; readonly message: string }
  >
}

/** A node of the platform's render tree: an element the mod drew, or text. */
type ModNode = ModElement | string | number | null | undefined

/** A plain-data element of the render tree; the mod builds it and never reads its fields. */
interface ModElement {
  readonly type: string
}

/** An element constructor from `$.ui.resolve`: its props and children make one element. */
type ModElementConstructor = (
  props: Record<string, unknown> | null,
  ...children: unknown[]
) => ModElement

/**
 * The element table a render hook draws with: only the constructors the mod uses. `Select`, `Input`
 * and `Button` are not on every surface, so a drawing probes for them before it uses one.
 */
type ModElements = Readonly<Record<"Box" | "Text", ModElementConstructor>> &
  Partial<Readonly<Record<"Select" | "Input" | "Button", ModElementConstructor>>>

/** Result of `ui.open`: whether the pane is drawn now, or waits undrawn. */
interface ModUiOpenResult {
  readonly isPlaced: boolean
}

/** One of the plugin's open panes, as `ui.panes` lists it. */
interface ModUiPane {
  readonly id: string
  readonly isPlaced: boolean
}

/** The options object of `ui.ask`: 2-4 option labels and a chip of at most 12 characters beside the question. */
interface ModAskOptions {
  readonly options: readonly string[]
  readonly header?: string
  readonly multiSelect?: true
}

/**
 * What `ui.open` takes: `focus` asks for the keyboard, `closeOnEscape` closes the pane on the Escape
 * that hands the keyboard back, and `holdToasts` holds every toast while the pane is shown.
 */
interface ModUiOpenArgs {
  readonly id: string
  readonly title: string
  readonly focus?: true
  readonly closeOnEscape?: true
  readonly holdToasts?: true
}

/**
 * UI services: `log` writes a line without starting a model turn (`debug` reaches the debug log
 * alone), and `ask` asks a choice dialog; `toast` shows a transient notice; `status` pins the
 * one-line status under the prompt, and `undefined` clears it. `open`, `close` and `panes` manage
 * the mod's panes, `invalidate` redraws its render hooks, and `resolve` hands a render hook its
 * element table.
 */
interface ModUi {
  log: (text: string, options: { readonly to: "transcript" | "debug" }) => void
  /** Asks one question with 2-4 option labels; the person's pick or typed text resolves, a dismissal or a `-p` run rejects. */
  ask: (question: string, options: readonly string[] | ModAskOptions) => Promise<string>
  toast: (text: string, options?: { readonly timeoutMs?: number }) => void
  status: (text: string | undefined) => void
  open: (pane: ModUiOpenArgs) => Promise<ModUiOpenResult>
  /** Closes one open pane; an id that is not open is left alone. */
  close: (pane: { readonly id: string }) => Promise<void>
  panes: () => Promise<readonly ModUiPane[]>
  invalidate: (event: "ui.render") => void
  resolve: (e: ModUiRender) => ModElements
}

/** Result of `prompt.submit`: the prompt it submitted, or the reason a hook dropped it. */
type ModSubmitResult = { readonly text: string } | { readonly drop: string }

/** Prompt services: `submit` admits a prompt as the person's next model turn. */
interface ModPrompt {
  submit: (input: { readonly text: string }) => Promise<ModSubmitResult>
}

/** Command services: `register` lists a slash command with Claude Code. */
interface ModCommand {
  readonly register: (spec: ClaudeCommandSpec) => Promise<unknown>
}

/** Turn services: `abort` cancels one model turn by its id. */
interface ModTurn {
  readonly abort: (input: { readonly turnId: string }) => Promise<unknown>
}

/** One row `session.append` adds: a `system` row is a notice the model never reads; its content is one text block. */
interface ModAppendArgs {
  readonly message: {
    readonly type: "user" | "system"
    readonly content: readonly { readonly type: "text"; readonly text: string }[]
  }
}

/** Result of `session.append`: the stored row's id, or the reason a hook refused it, nothing stored. */
type ModAppendResult =
  | { readonly uuid: string; readonly deny?: undefined }
  | { readonly deny: string }

/**
 * Session services: `model` reads the main session's model reference in the host grammar, and
 * `append` adds a row to the main conversation without starting a model turn.
 */
interface ModSession {
  model: () => string | Promise<string>
  append: (args: ModAppendArgs) => Promise<ModAppendResult>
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
  /** A ui.render handler for one component: it fires only for drawings of that component. */
  (
    event: "ui.render",
    filter: { readonly component: string },
    handler: ModHandler<ModEvents["ui.render"]>,
  ): void
}

declare global {
  /** The JSX factory the engine resolves by name: a plain-data element from a constructor and its props. */
  const h: (
    tag: ModElementConstructor,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ) => ModNode

  /** `<>...</>`: the platform's column of the children. */
  const Fragment: (props: { children?: unknown[] }) => ModElement
}

/** The module's exported `register` function, called once per mod load. */
type Register = (on: ModOn) => void

export type {
  ModAppendResult,
  ModAskOptions,
  ModElement,
  ModElements,
  ModHookContext,
  ModNode,
  ModOn,
  ModSubmitResult,
  ModUiRender,
  Register,
}
