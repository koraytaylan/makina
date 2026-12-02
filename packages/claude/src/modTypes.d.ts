/**
 * Hand-declared subset of the Claude Code function-hook API that the makina mod
 * uses. The mod is loaded by Claude's own loader, so it cannot import an npm
 * package; this file carries the declarations instead. Only the members the mod
 * calls are declared, and each one matches the documented shape the Phase 1
 * spikes confirmed on Claude Code 2.1.312.
 */

import type { SHELL_ID_KEY, TASK_ID_KEY } from "../../core/src/externalKeys.ts"
import type { ClaudeCommandSpec } from "./commandCatalog.ts"
import type {
  ModHandler,
  ModRegistration,
  ModResult,
  ModStreamEvent,
  ModStreamHandler,
} from "./modHookTypes.js"
import type {
  ModAgent,
  ModAgentOffer,
  ModCompactInput,
  ModMessage,
  ModPromptSubmit,
  ModSpawnInput,
  ModSubagentStart,
  ModTool,
  ModToolCheck,
  ModTurnComplete,
} from "./modRoleTypes.js"

/** Events the mod hooks, keyed by name. */
interface ModEvents {
  readonly "session.start": ModSessionStart
  readonly "session.end": ModSessionEnd
  readonly "tool.call": ModToolCall
  readonly "turn.start": ModTurnStart
  readonly "turn.step": ModTurnStep
  readonly "command.run": ModCommandRun
  readonly "ui.render": ModUiRender
  readonly "agent.offer": ModAgentOffer
  readonly "agent.spawn": ModSpawnInput
  readonly "turn.complete": ModTurnComplete
  readonly "prompt.submit": ModPromptSubmit
  readonly "session.compact": ModCompactInput
  readonly "tool.check": ModToolCheck
  readonly "classic.SubagentStart": ModSubagentStart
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

/** tool.call input: the tool's full MCP name, as Claude Code reports it, and the arguments the role deny reads. */
interface ModToolCall {
  readonly tool: string
  /** TaskStop's target. */
  readonly [TASK_ID_KEY]?: unknown
  /** TaskStop's older spelling of its target. */
  readonly [SHELL_ID_KEY]?: unknown
  /** SendMessage's recipient. */
  readonly to?: unknown
}

/** turn.start input: the id of the model turn that starts, and the subagent it runs in, absent on the main loop. */
interface ModTurnStart {
  readonly turnId: string
  readonly agentId?: string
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
  readonly props?: import("./modHookTypes.js").ModPaneProps
}

/** turn.step input: the model and effort the step runs at, as Claude reports them, and the subagent it runs in, absent on the main loop. */
interface ModTurnStep {
  readonly model?: string
  readonly effort: string | number
  readonly agentId?: string
}

/** A timer returned by `$.clock.after`; cancelling after it fired is a no-op. */
interface ModTimer {
  cancel: () => void
}

/** Clock services: `after` schedules a callback once; `every` calls it each period until its timer is cancelled; `now` reads the time. */
interface ModClock {
  after: (ms: number, fn: () => void) => ModTimer
  every: (ms: number, fn: () => void) => ModTimer
  now: () => Promise<number>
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
  /** Puts an agent's transcript in the main view, only in answer to the person's own input. */
  view: (view: { readonly agentId: string }) => Promise<{ readonly deny?: string }>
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

/**
 * Session services: `model` reads the main session's model reference in the host grammar, `messages` an agent's
 * transcript, `send` queues a message for an agent, which resumes it when it has ended, and `version` names the build.
 */
interface ModSession {
  model: () => string | Promise<string>
  version: () => Promise<{ readonly base?: string }>
  messages: (input: {
    readonly agentId: string
  }) => Promise<readonly ModMessage[] | { readonly deny: string }>
  send: (input: {
    readonly to: { readonly agentId: string }
    readonly text: string
  }) => Promise<
    { readonly isDelivered: true } | { readonly isDelivered: false; readonly reason: string }
  >
}

/**
 * Settings services: `read` resolves the settings merged over every source, keyed as a settings.json
 * is, a plain-data snapshot each call.
 */
interface ModSettings {
  read: () => Promise<Readonly<Record<string, unknown>>>
}

/** Filesystem services on absolute paths. */
interface ModFs {
  read: (path: string) => Promise<string>
  /** Writes a file whole, creating it and its directories as needed. */
  write: (path: string, text: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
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
  readonly settings: ModSettings
  readonly env: ModEnv
  readonly command: ModCommand
  readonly turn: ModTurn
  readonly agent: ModAgent
  readonly tool: ModTool
}

/** Registers a handler for one hooked event: a streaming event takes a generator handler, every other a promise handler. */
interface ModOn {
  <K extends Exclude<keyof ModEvents, ModStreamEvent>>(
    event: K,
    handler: ModHandler<ModEvents[K], ModResult<K>>,
  ): ModRegistration<ModEvents[K], ModResult<K>>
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
  ModAskOptions,
  ModElement,
  ModElements,
  ModEvents,
  ModHookContext,
  ModNode,
  ModOn,
  ModSubmitResult,
  ModToolCall,
  ModUiRender,
  Register,
}
