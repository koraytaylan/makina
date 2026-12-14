/** The owner record of a role state directory, and the startup sweep that removes the directories a dead engine left. */
import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { reapOrphanRoles } from "../src/lifecycleRoles.ts"
import { processIdentity } from "../src/roleProcessIdentity.ts"
import { makeOwnedStateDirectory, OWNER_RECORD_FILE } from "../src/roleStateOwner.ts"
import {
  DEAD_OWNER,
  DEAD_PID,
  LABEL,
  recordText,
  writePidRecord,
} from "./claudeRoleLifecycleFixtures.ts"
import { childExit, sleeper } from "./claudeRoleProcessHarness.ts"

const scratchRoot = scratchDirectories("claude-role-state-owner-")

/** A session id a pid record names. */
const SESSION_ID = randomUUID()

/** The live engines each test spawned, killed after it. */
const engines: ReturnType<typeof sleeper>[] = []

afterEach(async () => {
  const spawned = engines.splice(0)
  for (const engine of spawned) {
    engine.kill("SIGKILL")
  }
  await Promise.all(spawned.map(childExit))
})

/** The owner record of a live process other than this one, as another live engine's would be. */
async function liveEngine(cwd: string): Promise<{ pid: number; startTime: string }> {
  const engine = sleeper(randomUUID(), cwd)
  engines.push(engine)
  const pid = engine.pid ?? 0
  const identity = await within(processIdentity(pid), "engine identity")
  if (identity === undefined) {
    throw new Error(`the live engine ${pid} has no identity`)
  }
  return { pid, startTime: identity.startTime }
}

/** Makes the state directory `name` under `root` with `owner` as its owner record text, and returns it. */
async function ownedDirectory(root: string, name: string, owner: string): Promise<string> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, OWNER_RECORD_FILE), owner)
  return directory
}

/** The staging directory a new state directory of `owner` is made in before it is renamed into place. */
async function stagingDirectory(
  root: string,
  owner: { pid: number; startTime: string },
): Promise<string> {
  const directory = join(root, `.staging-${owner.pid}-${owner.startTime}-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  return directory
}

test("a new state directory is made with this engine's owner record, leaving no staging directory", async () => {
  const root = await scratchRoot()
  const directory = join(root, "roles", SESSION_ID)
  await makeOwnedStateDirectory(directory)
  const identity = await processIdentity(process.pid)
  expect(JSON.parse(readFileSync(join(directory, OWNER_RECORD_FILE), "utf8"))).toEqual({
    pid: process.pid,
    startTime: identity?.startTime,
  })
  expect(await readdir(join(root, "roles"))).toEqual([SESSION_ID])
})

test("a state directory that cannot be renamed into place fails its start and leaves no staging directory", async () => {
  const root = await scratchRoot()
  const directory = join(root, SESSION_ID)
  await symlink(join(root, "missing"), directory)
  await expect(makeOwnedStateDirectory(directory)).rejects.toThrow()
  expect(await readdir(root)).toEqual([SESSION_ID])
})

test("an existing state directory keeps its files and has its owner record written again", async () => {
  const root = await scratchRoot()
  const directory = await ownedDirectory(root, SESSION_ID, JSON.stringify(DEAD_OWNER))
  await writeFile(join(directory, "role.json"), "{}")
  await makeOwnedStateDirectory(directory)
  expect(JSON.parse(readFileSync(join(directory, OWNER_RECORD_FILE), "utf8")).pid).toBe(process.pid)
  expect(readFileSync(join(directory, "role.json"), "utf8")).toBe("{}")
})

test("the sweep removes a directory whose owner engine died, with its stale pid record", async () => {
  const root = await scratchRoot()
  const directory = await ownedDirectory(root, "orphan", JSON.stringify(DEAD_OWNER))
  await writePidRecord(root, "orphan", recordText(DEAD_PID, "1", SESSION_ID))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(directory)).toBe(false)
})

test("the sweep keeps a directory whose owner engine is still live", async () => {
  const root = await scratchRoot()
  const owner = await liveEngine(root)
  const directory = await ownedDirectory(root, "live", JSON.stringify(owner))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(join(directory, OWNER_RECORD_FILE))).toBe(true)
})

test("the sweep keeps a directory with no owner record, since its owner is unknown", async () => {
  const root = await scratchRoot()
  const directory = join(root, "unknown")
  await mkdir(directory)
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(directory)).toBe(true)
})

test("the sweep keeps a directory whose role a live engine still supervises, whatever its owner record says", async () => {
  const root = await scratchRoot()
  const directory = await ownedDirectory(root, "supervised", JSON.stringify(DEAD_OWNER))
  const pidRecord = await writePidRecord(
    root,
    "supervised",
    recordText(DEAD_PID, "1", SESSION_ID, await liveEngine(root)),
  )
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(pidRecord)).toBe(true)
  expect(existsSync(directory)).toBe(true)
})

test("the sweep keeps a dead engine's directory whose pid record cannot be reaped, so its process can still be found", async () => {
  const root = await scratchRoot()
  const directory = await ownedDirectory(root, "unreaped", JSON.stringify(DEAD_OWNER))
  const pidRecord = await writePidRecord(root, "unreaped", '{"pid": "not a pid"}')
  await within(reapOrphanRoles(root), LABEL)
  expect(readFileSync(pidRecord, "utf8")).toBe('{"pid": "not a pid"}')
  expect(existsSync(directory)).toBe(true)
})

test("a malformed owner record is logged and its directory kept, and the other directories are still swept", async () => {
  const root = await scratchRoot()
  const broken = await ownedDirectory(root, "broken", '{"pid": "not a pid"}')
  const orphan = await ownedDirectory(root, "orphan", JSON.stringify(DEAD_OWNER))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(broken)).toBe(true)
  expect(existsSync(orphan)).toBe(false)
  expect(readFileSync(diagnosticsPath(), "utf8")).toContain(
    `role state broken could not be reaped: ${asRefusal(`owner record ${join(broken, OWNER_RECORD_FILE)} is malformed`)}`,
  )
})

test("the sweep removes a dead engine's staging directory by the owner its name records, and keeps a live one's", async () => {
  const root = await scratchRoot()
  const dead = await stagingDirectory(root, DEAD_OWNER)
  const live = await stagingDirectory(root, await liveEngine(root))
  await within(reapOrphanRoles(root), LABEL)
  expect(existsSync(dead)).toBe(false)
  expect(existsSync(live)).toBe(true)
})
