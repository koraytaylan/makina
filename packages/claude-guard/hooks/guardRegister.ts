/**
 * Makina's guard plugin, the companion of the mod that spawns role agents. Claude Code skips a plugin's own hooks
 * for an agent it spawned outside a live hook frame, and the mod spawns as the engine's requests arrive, so what must see those
 * agents lives here, in a second plugin: placing each role agent in its checkout, pinning its model and effort on
 * every request, recording its compactions, which the spawner does not hear either, dropping the hand-backs and
 * task notifications that would wake the main model, and clearing the permission check on the mod's own bridge calls.
 * It decides nothing else: an agent of any other type passes untouched, and with this plugin gone a role's own hook
 * refuses every tool, since the agent then runs outside its checkout.
 */

import type {
  ModCompactInput,
  ModCompactResult,
  ModSpawnInput,
} from "../../claude/src/modRoleTypes.js"
import type { ModHookContext, Register } from "../../claude/src/modTypes.js"
import {
  AGENT_BINDINGS_DIRECTORY,
  announcedAgentId,
  boundRoleId,
  guardStateRoot,
  isModBridgeTool,
  isRoleAgentType,
  MOD_PLUGIN_NAME,
  parseRoleAgentRecord,
  ROLE_COMPACTIONS_DIRECTORY,
  ROLE_RECORD_FILE,
  type RoleAgentRecord,
  roleIdOfDescription,
} from "./guardSupport.ts"

/** The refusal of a role spawn the guard could not place. */
const UNPLACED_SPAWN_REFUSAL = "this role agent has no readable role record, so it was not started"
/** What the person's transcript says for a dropped hand-back or notification. */
const DROPPED_PROMPT_REASON = "a Makina role reports to the engine, not to the conversation"

/** The role state root this session's environment names; refuses when it names none. */
async function stateRoot($: ModHookContext): Promise<string> {
  const root = guardStateRoot(await $.env.get("XDG_STATE_HOME"), await $.env.get("HOME"))
  if (root === undefined) {
    throw new Error("the environment names no state home")
  }
  return root
}

/** Read `path` if present, tolerating concurrent removal between exists check and read. */
async function readIfPresent($: ModHookContext, path: string): Promise<string | undefined> {
  if (!(await $.fs.exists(path))) {
    return undefined
  }
  try {
    return await $.fs.read(path)
  } catch (error) {
    if (!(await $.fs.exists(path))) {
      return undefined
    }
    throw error
  }
}

/** Maximum cached spawn-time agent pin entries retained across reloads. */
const MAX_CACHED_AGENT_PINS = 256
const GUARD_AGENT_PIN_REGISTRY_KEY = Symbol.for("makina.claude-guard.agent-pins")

interface CachedAgentPin {
  readonly roleId: string
  readonly record: RoleAgentRecord
}

function pinCache(): Map<string, CachedAgentPin> {
  const host = globalThis as typeof globalThis &
    Record<symbol, Map<string, CachedAgentPin> | undefined>
  const existing = host[GUARD_AGENT_PIN_REGISTRY_KEY]
  if (existing !== undefined) {
    return existing
  }
  const cache = new Map<string, CachedAgentPin>()
  host[GUARD_AGENT_PIN_REGISTRY_KEY] = cache
  return cache
}

function pinCacheKey(root: string, agentId: string): string {
  return `${root}\0${agentId}`
}

function cacheAgentPin(root: string, agentId: string, entry: CachedAgentPin): void {
  const cache = pinCache()
  const key = pinCacheKey(root, agentId)
  cache.delete(key)
  cache.set(key, entry)
  if (cache.size > MAX_CACHED_AGENT_PINS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
}

async function cachedAgentPin(
  $: ModHookContext,
  root: string,
  agentId: string,
): Promise<CachedAgentPin | undefined> {
  const cache = pinCache()
  const key = pinCacheKey(root, agentId)
  const entry = cache.get(key)
  if (entry === undefined) {
    return undefined
  }
  if (!(await $.fs.exists(`${root}/${entry.roleId}/${ROLE_RECORD_FILE}`))) {
    cache.delete(key)
    return undefined
  }
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

/** The role bound to `agentId`, or undefined for an agent no role owns. */
async function roleOfAgent($: ModHookContext, agentId: string): Promise<string | undefined> {
  const root = await stateRoot($)
  const text = await readIfPresent($, `${root}/${AGENT_BINDINGS_DIRECTORY}/${agentId}`)
  if (text !== undefined) {
    return boundRoleId(text)
  }
  return (await cachedAgentPin($, root, agentId))?.roleId
}

/** The record of a role, or undefined when it is missing or malformed. */
async function roleRecord(
  $: ModHookContext,
  roleId: string,
  root?: string,
): Promise<RoleAgentRecord | undefined> {
  const base = root ?? (await stateRoot($))
  const text = await readIfPresent($, `${base}/${roleId}/${ROLE_RECORD_FILE}`)
  if (text === undefined) {
    return undefined
  }
  return parseRoleAgentRecord(text)
}

/** The record of the role `agentId` serves, or undefined for the main loop and for an agent no role owns. */
async function pinOfAgent(
  $: ModHookContext,
  agentId: string | undefined,
): Promise<RoleAgentRecord | undefined> {
  if (agentId === undefined) {
    return undefined
  }
  const root = await stateRoot($)
  const binding = await readIfPresent($, `${root}/${AGENT_BINDINGS_DIRECTORY}/${agentId}`)
  if (binding !== undefined) {
    const roleId = boundRoleId(binding)
    if (roleId === undefined) {
      return undefined
    }
    const record = await roleRecord($, roleId, root)
    if (record !== undefined) {
      cacheAgentPin(root, agentId, { roleId, record })
    }
    return record
  }
  const cached = await cachedAgentPin($, root, agentId)
  if (cached === undefined) {
    return undefined
  }
  return (await roleRecord($, cached.roleId, root)) ?? cached.record
}

/**
 * The input a spawn of a role type goes on with: a new agent is placed in the checkout its description's role
 * records, and a resumed one, which keeps its directory, must already be bound. Undefined refuses the spawn.
 */
async function resolvePlacedSpawn(
  $: ModHookContext,
  e: ModSpawnInput,
): Promise<
  | { readonly input: ModSpawnInput; readonly meta?: CachedAgentPin; readonly root: string }
  | undefined
> {
  const root = await stateRoot($)
  if (e.resume !== undefined) {
    if ((await roleOfAgent($, e.resume.agentId)) === undefined) {
      return undefined
    }
    return { input: e, root }
  }
  const roleId = roleIdOfDescription(e.description)
  if (roleId === undefined) {
    return undefined
  }
  const record = await roleRecord($, roleId, root)
  if (record === undefined) {
    return undefined
  }
  return { input: { ...e, cwd: record.checkout }, meta: { roleId, record }, root }
}

/**
 * Records a role agent's finished compaction beside its role, for the engine to read: its counts alone, never the
 * transcript the result carries. A skipped compaction leaves no record.
 */
async function recordCompaction(
  $: ModHookContext,
  e: ModCompactInput,
  result: ModCompactResult,
): Promise<void> {
  if (e.agentId === undefined || result.skip !== undefined) {
    return
  }
  const roleId = await roleOfAgent($, e.agentId)
  if (roleId === undefined) {
    return
  }
  const { tokensBefore, tokensAfter, usage } = result
  await $.fs.write(
    `${await stateRoot($)}/${roleId}/${ROLE_COMPACTIONS_DIRECTORY}/${await $.clock.now()}.json`,
    JSON.stringify({ trigger: e.trigger, tokensBefore, tokensAfter, usage }),
  )
}

export const register: Register = (on) => {
  on("agent.spawn", async ($, e, next) => {
    if (!isRoleAgentType(e.subagentType)) {
      return next(e)
    }
    const placed = await resolvePlacedSpawn($, e)
    if (placed === undefined) {
      return { deny: UNPLACED_SPAWN_REFUSAL }
    }
    const spawned = await next(placed.input)
    if (
      placed.meta !== undefined &&
      typeof spawned === "object" &&
      spawned !== null &&
      "agentId" in spawned &&
      typeof spawned.agentId === "string"
    ) {
      cacheAgentPin(placed.root, spawned.agentId, placed.meta)
    }
    return spawned
  }).catch((_context, e, next) => {
    if (next.called) {
      return next(e)
    }
    return { deny: UNPLACED_SPAWN_REFUSAL }
  })
  on("turn.step", async function* ($, e, next) {
    const record = await pinOfAgent($, e.agentId)
    if (record === undefined) {
      return yield* next(e)
    }
    return yield* next({ ...e, model: record.model, effort: record.effort })
  })
  on("prompt.submit", async ($, e, next) => {
    const agentId = announcedAgentId(e.origin.kind, e.text)
    if (agentId !== undefined && (await roleOfAgent($, agentId)) !== undefined) {
      return { drop: DROPPED_PROMPT_REASON }
    }
    return next(e)
  })
  on("session.compact", async ($, e, next) => {
    const result = await next(e)
    try {
      await recordCompaction($, e, result)
    } catch {
      // Best-effort compaction accounting must never fail the compaction hook.
    }
    return result
  })
  on("tool.check", (_context, e, next) => {
    if (next.origin?.plugin === MOD_PLUGIN_NAME && isModBridgeTool(e.tool)) {
      return Promise.resolve({ decision: "allow" })
    }
    return next(e)
  })
}
