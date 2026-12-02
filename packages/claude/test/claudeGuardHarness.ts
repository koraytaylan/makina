/** Fixtures of the guard plugin's suites: its hooks as registered, and a `$` over an in-memory state tree. */
import { register } from "@makina/claude-guard/hooks/guardRegister.ts"
import {
  AGENT_BINDINGS_DIRECTORY,
  guardStateRoot,
  ROLE_RECORD_FILE,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { XDG_STATE_HOME_KEY } from "@makina/core/externalKeys.ts"
import type { ModHookContext, ModOn } from "../src/modTypes.js"
import { withIdleRoleServices } from "./claudeFakeAgents.ts"

const ROLE_ID = "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10"
const AGENT_ID = "a0ca25f2c46c5fa89"
const STRANGER_ID = "ab5f937f291981f15"
const STATE_HOME = "/state"
const ROOT = guardStateRoot(STATE_HOME, undefined) ?? ""
const RECORD = { checkout: "/worktrees/task", model: "sonnet", effort: "medium" }
const CLOCK_NOW = 1234

type Hook = (...args: unknown[]) => unknown

/** The guard's hooks and `.catch` handlers, by event. */
function guardHooks() {
  const hooks = new Map<string, Hook>()
  const caught = new Map<string, Hook>()
  const on = (event: string, hook: Hook) => {
    hooks.set(event, hook)
    return {
      catch: (handler: Hook) => {
        caught.set(event, handler)
      },
    }
  }
  register(on as unknown as ModOn)
  return { hooks, caught }
}

/** A `$` over a file map: a path absent from it does not exist. */
function guardContext(files: Readonly<Record<string, string>> = {}) {
  const written = new Map<string, string>()
  const stateVariables: Readonly<Record<string, string>> = { [XDG_STATE_HOME_KEY]: STATE_HOME }
  const $ = withIdleRoleServices({
    plugin: { name: "makina-guard", root: "/guard" },
    env: { get: (name: string) => Promise.resolve(stateVariables[name]) },
    clock: {},
    session: {},
    ui: {},
    fs: {
      exists: (path: string) => Promise.resolve(Object.hasOwn(files, path)),
      read: (path: string) => {
        const text = files[path]
        if (text === undefined) {
          return Promise.reject(new Error(`no file ${path}`))
        }
        return Promise.resolve(text)
      },
      write: (path: string, text: string) => {
        written.set(path, text)
        return Promise.resolve()
      },
    },
  })
  return {
    $: { ...$, clock: { now: () => Promise.resolve(CLOCK_NOW) } } as unknown as ModHookContext,
    written,
  }
}

/** The state of one bound role: its record and its agent's binding. */
function boundState(record: unknown = RECORD): Record<string, string> {
  return {
    [`${ROOT}/${ROLE_ID}/${ROLE_RECORD_FILE}`]: JSON.stringify(record),
    [`${ROOT}/${AGENT_BINDINGS_DIRECTORY}/${AGENT_ID}`]: JSON.stringify({
      roleId: ROLE_ID,
      rulesDigest: "digest",
    }),
  }
}

/** A `next` that records what reached it and answers `result`. */
function recordingNext(result: unknown = { model: "claude-fake-1", agentId: AGENT_ID }) {
  const seen: unknown[] = []
  const next = (event: unknown) => {
    seen.push(event)
    return Promise.resolve(result)
  }
  return { seen, next }
}

export {
  AGENT_ID,
  boundState,
  CLOCK_NOW,
  guardContext,
  guardHooks,
  RECORD,
  ROLE_ID,
  ROOT,
  recordingNext,
  STRANGER_ID,
}
