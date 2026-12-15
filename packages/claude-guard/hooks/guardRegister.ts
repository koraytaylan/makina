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
  type CachedAgentPin,
  cacheAgentPin,
  cachedPinEntry,
  cachedPinForAgentId,
  evictCachedPin,
  guardStateRoot,
  isKnownRoleAgent,
  isModBridgeTool,
  isRoleAgentType,
  MOD_PLUGIN_NAME,
  parseRoleAgentRecord,
  ROLE_COMPACTIONS_DIRECTORY,
  ROLE_RECORD_FILE,
  type RoleAgentRecord,
  rememberRoleAgent,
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

async function cachedAgentPin(
  $: ModHookContext,
  root: string,
  agentId: string,
): Promise<CachedAgentPin | undefined> {
  const entry = cachedPinEntry(root, agentId)
  if (entry === undefined) {
    return undefined
  }
  if (!(await $.fs.exists(`${root}/${entry.roleId}/${ROLE_RECORD_FILE}`))) {
    evictCachedPin(root, agentId)
    return undefined
  }
  return entry
}

/** The role bound to `agentId`, or undefined for an agent no role owns. */
async function roleOfAgent(
  $: ModHookContext,
  agentId: string,
  resolveRoot: () => Promise<string> = () => stateRoot($),
): Promise<string | undefined> {
  const root = await resolveRoot()
  const text = await readIfPresent($, `${root}/${AGENT_BINDINGS_DIRECTORY}/${agentId}`)
  if (text !== undefined) {
    const roleId = boundRoleId(text)
    if (roleId !== undefined) {
      rememberRoleAgent(agentId)
    }
    return roleId
  }
  return (await cachedAgentPin($, root, agentId))?.roleId
}

/** The record of a role, or undefined when it is missing or malformed. */
async function roleRecord(
  $: ModHookContext,
  roleId: string,
  root: string,
): Promise<RoleAgentRecord | undefined> {
  const text = await readIfPresent($, `${root}/${roleId}/${ROLE_RECORD_FILE}`)
  if (text === undefined) {
    return undefined
  }
  return parseRoleAgentRecord(text)
}

/** The record of the role `agentId` serves, checking in-memory cache first, or undefined for other agents. */
async function pinOfAgent(
  $: ModHookContext,
  agentId: string | undefined,
  resolveRoot: () => Promise<string> = () => stateRoot($),
): Promise<RoleAgentRecord | undefined> {
  if (agentId === undefined) {
    return undefined
  }
  const root = await resolveRoot()
  const fastHit = cachedPinEntry(root, agentId)
  if (fastHit !== undefined) {
    rememberRoleAgent(agentId)
    return fastHit.record
  }
  const binding = await readIfPresent($, `${root}/${AGENT_BINDINGS_DIRECTORY}/${agentId}`)
  if (binding === undefined) {
    return undefined
  }
  const roleId = boundRoleId(binding)
  if (roleId === undefined) {
    return undefined
  }
  rememberRoleAgent(agentId)
  const record = await roleRecord($, roleId, root)
  if (record !== undefined) {
    cacheAgentPin(root, agentId, { roleId, record })
  }
  return record
}

/**
 * The input a spawn of a role type goes on with: a new agent is placed in the checkout its description's role
 * records, and a resumed one, which keeps its directory, must already be bound. Undefined refuses the spawn.
 */
async function resolvePlacedSpawn(
  $: ModHookContext,
  e: ModSpawnInput,
  resolveRoot: () => Promise<string>,
): Promise<
  | { readonly input: ModSpawnInput; readonly meta?: CachedAgentPin; readonly root: string }
  | undefined
> {
  const root = await resolveRoot()
  if (e.resume !== undefined) {
    if ((await roleOfAgent($, e.resume.agentId, resolveRoot)) === undefined) {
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
  resolveRoot: () => Promise<string>,
): Promise<void> {
  if (e.agentId === undefined || result.skip !== undefined) {
    return
  }
  const roleId = await roleOfAgent($, e.agentId, resolveRoot)
  if (roleId === undefined) {
    return
  }
  const { tokensBefore, tokensAfter, usage } = result
  await $.fs.write(
    `${await resolveRoot()}/${roleId}/${ROLE_COMPACTIONS_DIRECTORY}/${await $.clock.now()}.json`,
    JSON.stringify({ trigger: e.trigger, tokensBefore, tokensAfter, usage }),
  )
}

async function resolveTurnPin(
  $: ModHookContext,
  agentId: string | undefined,
  resolveRoot: () => Promise<string>,
): Promise<RoleAgentRecord | undefined> {
  let record: RoleAgentRecord | undefined
  try {
    record = await pinOfAgent($, agentId, resolveRoot)
  } catch (error) {
    if (agentId === undefined) {
      throw error
    }
    record = cachedPinForAgentId(agentId)
    if (record === undefined) {
      if (isKnownRoleAgent(agentId)) {
        throw new Error("this role agent's model pin could not be verified", { cause: error })
      }
      throw error
    }
  }
  if (record === undefined && agentId !== undefined && isKnownRoleAgent(agentId)) {
    throw new Error("this role agent's model pin could not be verified")
  }
  return record
}

function recordSpawnedRole(
  placed: { readonly root: string; readonly meta?: CachedAgentPin },
  spawned: unknown,
): void {
  if (
    typeof spawned !== "object" ||
    spawned === null ||
    !("agentId" in spawned) ||
    typeof spawned.agentId !== "string"
  ) {
    return
  }
  if (placed.meta === undefined) {
    rememberRoleAgent(spawned.agentId)
  } else {
    cacheAgentPin(placed.root, spawned.agentId, placed.meta)
  }
}

/** Claude Code follows hook context only into top-level functions. Keep the lookup per registration. */
function registeredRoot(
  $: ModHookContext,
  cache: { root: Promise<string> | undefined },
): Promise<string> {
  cache.root ??= stateRoot($).catch((error: unknown) => {
    cache.root = undefined
    throw error
  })
  return cache.root
}

export const register: Register = (on) => {
  const cache = { root: undefined }
  on("agent.spawn", async ($, e, next) => {
    if (!isRoleAgentType(e.subagentType)) {
      return next(e)
    }
    const placed = await resolvePlacedSpawn($, e, () => registeredRoot($, cache))
    if (placed === undefined) {
      return { deny: UNPLACED_SPAWN_REFUSAL }
    }
    if (e.resume !== undefined) {
      rememberRoleAgent(e.resume.agentId)
    }
    const spawned = await next(placed.input)
    recordSpawnedRole(placed, spawned)
    return spawned
  }).catch((_context, e, next) => {
    if (next.called) {
      return next(e)
    }
    return { deny: UNPLACED_SPAWN_REFUSAL }
  })
  on("turn.step", async function* ($, e, next) {
    const record = await resolveTurnPin($, e.agentId, () => registeredRoot($, cache))
    if (record === undefined) {
      return yield* next(e)
    }
    return yield* next({ ...e, model: record.model, effort: record.effort })
  })
  on("prompt.submit", async ($, e, next) => {
    const agentId = announcedAgentId(e.origin.kind, e.text)
    if (
      agentId !== undefined &&
      (isKnownRoleAgent(agentId) ||
        (await roleOfAgent($, agentId, () => registeredRoot($, cache))) !== undefined)
    ) {
      return { drop: DROPPED_PROMPT_REASON }
    }
    return next(e)
  })
  on("session.compact", async ($, e, next) => {
    const result = await next(e)
    try {
      await recordCompaction($, e, result, () => registeredRoot($, cache))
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
