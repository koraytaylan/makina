/** Fixtures of the role executor's suites: a mod context over the fake agent host, and the hooks the executor adds. */
import { ROLE_AGENT_TYPE_PREFIX } from "../claude-guard/hooks/guardSupport.ts"
import { BRIDGE_ROLE_EVENT_TOOL } from "../src/claude/bridgeProtocol.ts"
import { registerRoleHooks } from "../src/claude/modRoles.ts"
import { ROLE_MEMORY_REGISTRY_NAME } from "../src/claude/modRoleTurns.ts"
import type { ModMessage } from "../src/claude/modRoleTypes.js"
import type { ModHookContext, ModOn } from "../src/claude/modTypes.js"
import type { RoleWireEvent } from "../src/claude/roleWireEvents.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { noop } from "../src/noop.ts"
import { fakeAgentHost } from "./claudeFakeAgents.ts"
import { deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"

const ROLE_TYPE = `${ROLE_AGENT_TYPE_PREFIX}r-1234abcd`
const PROMPT_FILE = "/state/role/prompt"
const PROMPT = "The whole task packet."
const ADMISSION = "admission-1"
const AGENT = "agent1"
const CEILING = 2
const WAIT = { attempts: 200, intervalMs: 5 }

type Hook = (...args: unknown[]) => Promise<unknown>

/** Forgets what the executor remembered, as a fresh process would. */
function clearRoleMemory(): void {
  const host = globalThis as unknown as Record<symbol, unknown>
  host[registryKey(ROLE_MEMORY_REGISTRY_NAME)] = undefined
}

/** A mod context over a fake agent host and the given files, whose clock fires at once. */
function roleHarness(
  options: Parameters<typeof fakeAgentHost>[0] = {},
  files: Readonly<Record<string, string>> = { [PROMPT_FILE]: PROMPT },
) {
  const host = fakeAgentHost(options)
  const harness = deliveryHarness()
  const $ = {
    ...harness.$,
    agent: host.services.agent,
    tool: host.services.tool,
    session: { ...harness.$.session, ...host.services.session },
    clock: {
      ...harness.$.clock,
      after: (_ms: number, fn: () => void) => {
        queueMicrotask(fn)
        return { cancel: noop }
      },
    },
    fs: {
      ...harness.$.fs,
      read: (path: string) => {
        const text = files[path]
        if (text !== undefined) {
          return Promise.resolve(text)
        }
        if (path.startsWith("/state/")) {
          return Promise.reject(new Error(`no file ${path}`))
        }
        return harness.$.fs.read()
      },
    },
  } as unknown as ModHookContext
  return { host, harness, $ }
}

/** The role events the mod posted, in order. */
function postedEvents(harness: ReturnType<typeof deliveryHarness>): RoleWireEvent[] {
  return harness.calls
    .filter(({ tool }) => tool === BRIDGE_ROLE_EVENT_TOOL)
    .map(({ args }) => args.event as unknown as RoleWireEvent)
}

/** The hooks registerRoleHooks adds, with their `.catch` handlers. */
function roleHooks() {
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
  registerRoleHooks(on as unknown as ModOn, LIVE_SIGNAL)
  return { hooks, caught }
}

/** A spawn request of one role. */
function spawnRequest(ceiling = CEILING) {
  return {
    kind: "role.spawn" as const,
    admissionId: ADMISSION,
    type: ROLE_TYPE,
    description: "Developer",
    promptFile: PROMPT_FILE,
    ceiling,
  }
}

/** A send request to the first agent. */
function sendRequest() {
  return {
    kind: "role.send" as const,
    admissionId: ADMISSION,
    agentId: AGENT,
    promptFile: PROMPT_FILE,
  }
}

/** Fires the turn.complete hook for `agentId` and returns what reached the chain beneath it. */
async function completeTurn($: ModHookContext, agentId: string | undefined, extra = {}) {
  const seen: unknown[] = []
  const e = { turnId: "turn-1", reason: "answer", agentId, ...extra }
  await roleHooks().hooks.get("turn.complete")?.($, e, (event: unknown) => {
    seen.push(event)
    return Promise.resolve(undefined)
  })
  return seen
}

/** One assistant message. */
function assistant(text: string, toolUses: ModMessage["toolUses"] = []): ModMessage {
  return { role: "assistant", text, toolUses }
}

export {
  ADMISSION,
  AGENT,
  assistant,
  CEILING,
  clearRoleMemory,
  completeTurn,
  PROMPT,
  PROMPT_FILE,
  postedEvents,
  ROLE_TYPE,
  roleHarness,
  roleHooks,
  sendRequest,
  spawnRequest,
  WAIT,
}
