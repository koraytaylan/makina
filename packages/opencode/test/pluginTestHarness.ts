import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { required } from "@makina/core/test/required.ts"
import { setupMakina } from "../src/plugin.ts"
import { moveEvents } from "./moveEvents.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"

// The /makina-init commands create and commit to repositories of their own.
pinHermeticGitIdentity()

export let root = ""
export const EDITED_CONCURRENCY = 3
/** Short lookup bound so a hung host session request settles inside the test window. */
export const HUNG_LOOKUP_TIMEOUT_MS = 50
/** Unload hook of the plugin instance the latest {@link fixture} set up. */
export let unload: (() => Promise<void>) | undefined

export type ConfigTool = (input: unknown, sessionId?: string) => Promise<{ content: string }>

/** A registered server tool as the fixture's editor captured it. */
export interface RegisteredTool {
  name: string
  description?: string
  input?: { properties?: Record<string, { enum?: string[] }> }
  options?: { namespace?: string; permission?: string }
  execute: (input: unknown, execution: unknown) => Promise<{ content: string }>
}

/** Every server tool the latest {@link fixture} registered, keyed by name. */
export let registeredTools = new Map<string, RegisteredTool>()

/** Every tool namespace the latest {@link fixture} declared, in registration order. */
export let registeredNamespaces: unknown[] = []

/**
 * Git fixture whose sessions are bound to the checkout root, except
 * `nested-session` (a subdirectory) and `outside-session` (a non-Git folder).
 */
export async function fixture(): Promise<ConfigTool> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), "makina-plugin-"))
  await gitOk(root, ["init", "-q", "-b", "main"])
  const locations: Record<string, string> = {
    "nested-session": join(root, "src"),
    "outside-session": join(root, "..", `${basename(root)}-outside`),
  }
  const { context, tools, namespaces } = pluginRegistry<RegisteredTool>({
    session: {
      get: (input: { [SESSION_ID_FIELD]: string }) =>
        Promise.resolve({ location: { directory: locations[input.sessionID] ?? root } }),
    },
  })
  registeredTools = tools
  registeredNamespaces = namespaces
  unload = await setupMakina(withPluginHooks(context).context)
  const config = required(tools.get("config"), "tools get config")
  return (input, sessionId = "config-session") =>
    config.execute(input, { [SESSION_ID_FIELD]: sessionId, signal: new AbortController().signal })
}

export interface SessionMoveInput {
  [SESSION_ID_FIELD]: string
  directory: string
  delivery: string
}

export async function initCommandFixture(mode = "success") {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), "makina-init-command-"))
  let directory = root
  const prompts: Record<string, unknown>[] = []
  const notices: Record<string, unknown>[] = []
  const moves: SessionMoveInput[] = []
  const events = moveEvents()
  let pending = ""
  let move: ((input: SessionMoveInput) => Promise<void>) | undefined
  if (mode !== "missing") {
    move = (input: SessionMoveInput): Promise<void> => {
      moves.push(input)
      if (mode === "failure") {
        return Promise.reject(new Error("move unavailable"))
      }
      if (mode === "stale") {
        events.close()
      } else if (mode === "delayed") {
        pending = input.directory
      } else {
        ;({ directory } = input)
      }
      return Promise.resolve()
    }
  }
  const { context, commands } = pluginRegistry({
    event: events.event,
    session: {
      get: () => {
        const previous = directory
        if (pending) {
          queueMicrotask(() => {
            directory = pending
            pending = ""
            events.emit({
              type: "session.moved",
              data: { [SESSION_ID_FIELD]: "test", location: { directory } },
            })
          })
        }
        return Promise.resolve({ location: { directory: previous } })
      },
      move,
      prompt: (input: Record<string, unknown>) => {
        prompts.push(input)
        return Promise.resolve({})
      },
      synthetic: (input: Record<string, unknown>) => {
        notices.push(input)
        return Promise.resolve({})
      },
    },
  })
  const dispose = await setupMakina(withPluginHooks(context).context)
  return {
    command: required(commands.get(INIT_COMMAND_TEXT.name), "commands get INIT_COMMAND_TEXT name"),
    prompts,
    notices,
    moves,
    dispose,
    events,
  }
}

export async function cleanUpPluginFixture(): Promise<void> {
  await unload?.()
  unload = undefined
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
}
