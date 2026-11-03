import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_POLL_TOOL,
  type HostCommandResult,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { parseHostCommandResult, parseToolPayload } from "../src/claude/bridgeReplies.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import type { ModHookContext, ModOn } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { createMainSessionFacts } from "../src/claude/roleRegistry.ts"
import { IDLE_STATUS_LINE } from "../src/claude/statusLine.ts"
import { type BridgeContext, routeCall } from "../src/claude/toolRouter.ts"
import { factoryConfigPath } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { BRIDGE_TEST_TOKEN, signal, toolResult } from "./claudeMcpHarness.ts"
import { initTestRepository } from "./execution.ts"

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

/** Handlers the mod registers, typed as the loader calls them. */
export type CommandRunHandler = (
  ctx: ModHookContext,
  event: { readonly args: string },
) => Promise<{ readonly text: string }>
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

/** The hooks the mod registered: plain events by name, command runs under `command.run:<name>`. */
export function captureMod(): Map<string, unknown> {
  const hooks = new Map<string, unknown>()
  const on = ((event: string, second: unknown, third?: unknown): void => {
    if (typeof second === "function") {
      hooks.set(event, second)
      return
    }
    const filter = second as { readonly command: string }
    hooks.set(`${event}:${filter.command}`, third)
  }) as unknown as ModOn
  register(on)
  return hooks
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
  const ctx = {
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
      toast: (text: string) => {
        toasts.push(text)
      },
      status: (text: string | undefined) => {
        statuses.push(text)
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
  } as unknown as ModHookContext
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
