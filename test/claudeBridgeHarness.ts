import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  type BridgeJson,
  type HostCommandResult,
  MAX_LOOP_ID_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import { BRIDGE_QUEUE_REGISTRY_NAME, createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createState } from "../src/claude/bridgeQueueState.ts"
import { parseHostCommandResult, parseToolPayload } from "../src/claude/bridgeReplies.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import type { BridgeQueue } from "../src/claude/contract.ts"
import type { ModElement, ModElements, ModHookContext, ModOn } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { createMainSessionFacts } from "../src/claude/roleRegistry.ts"
import { IDLE_STATUS_LINE } from "../src/claude/statusLine.ts"
import { type BridgeContext, routeCall } from "../src/claude/toolRouter.ts"
import { factoryConfigPath } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { registryKey, reloadSafeRegistry } from "../src/hostRegistry.ts"
import { BRIDGE_TEST_TOKEN, signal, toolResult } from "./claudeMcpHarness.ts"
import { initTestRepository } from "./execution.ts"

/** Handlers the mod registers, typed as the loader calls them. */
type CommandRunHandler = (
  ctx: ModHookContext,
  event: { readonly args: string },
) => Promise<{ readonly text: string }>

const QUEUE_KEY = registryKey(BRIDGE_QUEUE_REGISTRY_NAME)
const host = globalThis as typeof globalThis & Record<symbol, unknown>
/** Prefix of the queue ids the suite seeds, standing in for the id a producer would issue. */
export const NONCE = "testnonce"
export const LOOP = "loop"
export const FIRST_ID = `${NONCE}-1`
export const SECOND_ID = `${NONCE}-2`
export const UNISSUED_ID = `${NONCE}-999`
export const HELD = { waitMs: BRIDGE_POLL_WAIT_MS, loopId: LOOP }
export const NOTHING = { ok: true as const, items: [], closed: false }
/** A cancel signal no test aborts, for polls that are not cancelled. */
export const UNCANCELLED = new AbortController().signal
/** A hold that expires on its own, well under the suite's await bound. */
export const SHORT_WAIT_MS = 10
/** Bound on any promise the suite awaits, so a hung queue fails instead of stalling. */
export const AWAIT_MS = 2000
/** `"é"` is four UTF-8 bytes of JSON text. */
export const QUOTED_E_ACUTE_BYTES = 4
export const NULL_JSON_BYTES = 4
export const FRACTIONAL_WAIT_MS = 1.5
export const OVERSIZE_ID_LENGTH = 70
export const OVERSIZE_LOOP_ID_LENGTH = MAX_LOOP_ID_LENGTH + 1
export const OUT_OF_RANGE_WAIT_MS = BRIDGE_POLL_WAIT_MS + 1

export const created: BridgeQueue[] = []

export function newQueue(): BridgeQueue {
  const queue = createBridgeQueue()
  created.push(queue)
  return queue
}

/** Adds an unacked item the way a producer would, so the delivery and ack paths have one to carry. */
export function seedItem(id: string, payload: BridgeJson): void {
  reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState).unacked.set(id, { id, payload })
}

/** Unwraps a bridge result, failing the test with `what` and the refusal reason when it was refused. */
export function okOrThrow<T extends { readonly ok: boolean }>(
  result: T,
  what: string,
): Extract<T, { readonly ok: true }> {
  if (!result.ok) {
    if ("reason" in result) {
      throw new Error(`${what} refused: ${String(result.reason)}`)
    }
    throw new Error(`${what} refused`)
  }
  return result as Extract<T, { readonly ok: true }>
}

/** Settles `promise` to one value: `onResolved` on success, `onRejected` rendering its rejection. */
export function settleTo<R>(
  promise: Promise<unknown>,
  onResolved: () => R,
  onRejected: (error: unknown) => R,
): Promise<R> {
  return promise.then(onResolved, onRejected)
}

/** The acknowledgement a first reply to `id` returns. */
export const acked = (id: string) => ({ ok: true as const, id, status: "acked" as const })

export async function closeQueues(): Promise<void> {
  await Promise.all(created.splice(0).map((queue) => queue.close()))
  delete host[QUEUE_KEY]
}

/** A repository with one commit in a fresh fixture folder from `scratch`, so its checkout root resolves. */
export async function repository(scratch: () => Promise<string>): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await gitOk(root, ["commit", "--allow-empty", "-q", "-m", "chore: initial commit"])
  return root
}

/** Runs one command in the checkout, as the engine does for a host_command. */
export function command(root: string, name: string, args = ""): Promise<HostCommandResult> {
  return runHostCommand({ projectDir: root }, name, args)
}

/** The bridge context the engine's router reads, with a fresh queue and command registry. */
export function engineBridge(projectDir: string, token = BRIDGE_TEST_TOKEN): BridgeContext {
  return {
    token,
    queue: createBridgeQueue(),
    commands: createCommandRegistry(),
    facts: createMainSessionFacts(),
    command: { projectDir },
    readStatus: () => Promise.resolve(IDLE_STATUS_LINE),
  }
}

/**
 * One host_command round trip through the engine router, decoded the way the mod decodes it. The
 * token is the caller's: the mod sends the credential it read, which the engine checks against its own.
 */
export async function bridgeCommand(
  bridge: BridgeContext,
  name: string,
  args: string,
  token = BRIDGE_TEST_TOKEN,
): Promise<HostCommandResult> {
  const result = await routeCall(
    bridge,
    { tools: () => [], sessionId: undefined, signal: signal() },
    { name: BRIDGE_COMMAND_TOOL, args: { name, args, token }, cancel: signal() },
  )
  return parseHostCommandResult(parseToolPayload(result))
}

/** The factory config file's text, or undefined when the checkout has none. */
export function configFile(root: string): Promise<string | undefined> {
  if (!existsSync(factoryConfigPath(root))) {
    return Promise.resolve(undefined)
  }
  return readFile(factoryConfigPath(root), "utf8")
}

/** The text of a successful command result; a refusal fails the test with its reason. */
export function textOf(result: HostCommandResult): string {
  if (!result.ok) {
    throw new Error(`command refused: ${result.reason}: ${result.message}`)
  }
  return result.text
}

/** The reason of a refused command result; a success fails the test. */
export function reasonOf(result: HostCommandResult): string {
  if (result.ok) {
    throw new Error(`command succeeded with: ${result.text}`)
  }
  return result.reason
}

export type TurnStartHandler = (
  ctx: ModHookContext,
  event: { readonly turnId: string },
  next: (event: { readonly turnId: string }) => Promise<unknown>,
) => Promise<unknown>
export type ToolCallHandler = (
  ctx: ModHookContext,
  event: { readonly tool: string },
  next: (event: { readonly tool: string }) => Promise<unknown>,
) => Promise<unknown>
export type SessionStartHandler = (
  ctx: ModHookContext,
  event: { readonly cwd: string; readonly isInteractive: boolean },
  next: (event: { readonly cwd: string; readonly isInteractive: boolean }) => Promise<unknown>,
) => Promise<unknown>

/** The run handler the mod registered for one command name. */
export function commandRunHandler(hooks: Map<string, unknown>, name: string): CommandRunHandler {
  return hooks.get(`command.run:${name}`) as CommandRunHandler
}

/** The hooks the mod registered: plain events by name, command runs under `command.run:<name>`, filtered render hooks under `ui.render:<component>`. */
export function captureMod(): Map<string, unknown> {
  const hooks = new Map<string, unknown>()
  const on = ((event: string, second: unknown, third?: unknown): void => {
    if (typeof second === "function") {
      hooks.set(event, second)
      return
    }
    const filter = second as { readonly command?: string; readonly component?: string }
    hooks.set(`${event}:${filter.command ?? filter.component}`, third)
  }) as unknown as ModOn
  register(on)
  return hooks
}

/**
 * An element table whose constructors keep their children, so a test can read the text a tree draws:
 * each element is its type and the children the render function passed in its props.
 */
export const RECORDING_ELEMENTS = Object.fromEntries(
  (["Box", "Text"] as const).map((name) => [
    name,
    (props: Record<string, unknown> | null) =>
      ({ type: name, children: props?.children }) as ModElement,
  ]),
) as ModElements

/**
 * Every string a drawn tree holds, in document order, through its nested children and arrays. The
 * render output reads its dynamic children through accessor functions, so an accessor is called.
 */
export function drawnText(node: unknown): string[] {
  if (typeof node === "string") {
    return [node]
  }
  if (typeof node === "function") {
    return drawnText(node())
  }
  if (Array.isArray(node)) {
    return node.flatMap(drawnText)
  }
  if (node !== null && typeof node === "object" && "children" in node) {
    return drawnText(node.children)
  }
  return []
}

/** A mod context whose engine calls go to `engine`, with its registrations and turn aborts recorded. */
export function modContext(
  root: string,
  engine: (name: string, args: Record<string, unknown>) => Promise<unknown>,
) {
  const registered: string[] = []
  const aborts: string[] = []
  const calls: string[] = []
  const statuses: (string | undefined)[] = []
  const toasts: string[] = []
  const periodic: { readonly ms: number; readonly fire: () => void }[] = []
  const ctx: ModHookContext = {
    plugin: { name: "makina", root },
    clock: {
      after: () => ({ cancel: () => undefined }),
      every: (ms: number, fire: () => void) => {
        periodic.push({ ms, fire })
        return { cancel: () => undefined }
      },
    },
    mcp: {
      call: (_server: string, tool: string, args: Record<string, unknown>) => {
        calls.push(tool)
        return engine(tool, args)
      },
    },
    ui: {
      log: () => undefined,
      ask: () => Promise.reject(new Error("no dialog answered in this test")),
      toast: (text: string) => {
        toasts.push(text)
      },
      status: (text: string | undefined) => {
        statuses.push(text)
      },
      open: () => Promise.resolve({ isPlaced: false }),
      panes: () => Promise.resolve([]),
      invalidate: () => undefined,
      resolve: () => {
        throw new Error("no render hook drew in this test")
      },
    },
    fs: { read: () => Promise.resolve(`${BRIDGE_TEST_TOKEN}\n`) },
    prompt: { submit: () => Promise.resolve({ text: "" }) },
    session: { model: () => "sonnet" },
    env: { get: () => Promise.resolve(undefined) },
    command: {
      register: (spec: { readonly name: string }) => {
        registered.push(spec.name)
        return Promise.resolve(undefined)
      },
    },
    turn: {
      abort: (input: { readonly turnId: string }) => {
        aborts.push(input.turnId)
        return Promise.resolve(undefined)
      },
    },
  }
  return { ctx, registered, aborts, calls, statuses, toasts, periodic }
}

/** The engine a mod reaches over the bridge: host_poll is answered closed, every other call runs through the router. */
export function engineFor(bridge: BridgeContext) {
  return (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === BRIDGE_POLL_TOOL) {
      return Promise.resolve(toolResult({ ok: true, items: [], closed: true }))
    }
    return routeCall(
      bridge,
      { tools: () => [], sessionId: undefined, signal: signal() },
      { name, args, cancel: signal() },
    )
  }
}

/** Passes an event to the next hook unchanged. */
export function passThrough<E>(event: E): Promise<unknown> {
  return Promise.resolve(event)
}

/**
 * Starts a main-chat session the way Claude Code does, with its interactivity, over an engine
 * bridge on `root`, and returns the captured hooks with the mod's context.
 */
export async function startMainSession(root: string, interactive: boolean) {
  const hooks = captureMod()
  const fake = modContext(root, engineFor(engineBridge(root)))
  const sessionStart = hooks.get("session.start") as (
    ctx: typeof fake.ctx,
    e: { readonly cwd: string; readonly isInteractive: boolean },
    next: typeof passThrough,
  ) => Promise<unknown>
  await sessionStart(fake.ctx, { cwd: root, isInteractive: interactive }, passThrough)
  return { hooks, fake }
}

/** An answer that dismisses its dialog step, which rejects as the platform does. */
export const DISMISSED: null = null

/** One dialog step the picker asked: its question and its option labels. */
export interface AskedStep {
  readonly question: string
  readonly options: readonly string[]
}

/**
 * Answers the mod's dialog steps in order: a label or typed text, or DISMISSED to reject the step.
 * Returns the steps asked, so each test checks what the person was offered at every step.
 */
export function answerDialog(
  ctx: ModHookContext,
  answers: readonly (string | null)[],
): AskedStep[] {
  const asked: AskedStep[] = []
  const queue = [...answers]
  ctx.ui.ask = (question, options) => {
    asked.push({ question, options })
    if (queue.length === 0) {
      return Promise.reject(new Error("unexpected dialog step"))
    }
    const answer = queue.shift()
    if (answer === DISMISSED) {
      return Promise.reject(new Error("dialog dismissed"))
    }
    return Promise.resolve(answer ?? "")
  }
  return asked
}

/** Runs `body` in a main-chat session over `root`, then ends the session so its loops settle. */
export async function inSession(
  root: string,
  interactive: boolean,
  body: (session: Awaited<ReturnType<typeof startMainSession>>) => Promise<void>,
): Promise<void> {
  const session = await startMainSession(root, interactive)
  try {
    await body(session)
  } finally {
    await (
      session.hooks.get("session.end") as (
        ctx: ModHookContext,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(session.fake.ctx, { reason: "test" }, passThrough)
  }
}
