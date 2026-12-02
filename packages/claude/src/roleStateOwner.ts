/**
 * The engine that owns a role's state directory. An engine removes the directories of its own roles when it
 * unloads; one that died leaves them behind, and a later engine removes a directory only when its recorded owner
 * is no longer the live process it was, so a directory a live engine still uses, or one whose owner is unknown,
 * is never removed. A new directory is made under a staging name that itself names its owner, given its owner
 * record and only then renamed into place, so no crash leaves a directory whose owner is unrecorded.
 */

import { randomUUID } from "node:crypto"
import { mkdir, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { engineOwner, isOwnerRecord, type OwnerRecord, ownerIsLive } from "./roleProcessRegistry.ts"

/** The owner record of a role's state directory. */
const OWNER_RECORD_FILE = "owner.json"
/** Byte bound for the owner record; a larger file fails the read closed. */
const MAX_OWNER_RECORD_BYTES = 1024
/** A staging directory's name: its owner's pid and start time, then a random id. */
const STAGING_NAME = /^\.staging-(?<pid>\d+)-(?<startTime>\d+)-[0-9a-f-]+$/u

function ownerRecordPath(stateDir: string): string {
  return join(stateDir, OWNER_RECORD_FILE)
}

/** Records `owner` as the owner of `stateDir`. */
async function writeOwnerRecord(stateDir: string, owner: OwnerRecord): Promise<void> {
  await writeFileAtomic(ownerRecordPath(stateDir), JSON.stringify(owner), {
    mode: PRIVATE_FILE_MODE,
  })
}

/**
 * Makes `stateDir` this engine's, with its owner record in it: an existing directory has its owner record
 * written again, and a new one is staged beside it and renamed into place with the record already inside. A
 * role's starts are serialized and its session id is unique, so nothing else makes the same directory meanwhile.
 */
async function makeOwnedStateDirectory(stateDir: string): Promise<void> {
  const owner = await engineOwner()
  if (await pathPresent(stateDir)) {
    await writeOwnerRecord(stateDir, owner)
    return
  }
  const staging = join(
    dirname(stateDir),
    `.staging-${owner.pid}-${owner.startTime}-${randomUUID()}`,
  )
  await mkdir(staging, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  try {
    await writeOwnerRecord(staging, owner)
    await rename(staging, stateDir)
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

/** The recorded owner of `stateDir`, or undefined when none is recorded; an unreadable or malformed record throws. */
async function readStateOwner(stateDir: string): Promise<OwnerRecord | undefined> {
  const staged = STAGING_NAME.exec(basename(stateDir))?.groups
  if (staged?.pid !== undefined && staged.startTime !== undefined) {
    return { pid: Number(staged.pid), startTime: staged.startTime }
  }
  const path = ownerRecordPath(stateDir)
  const text = await readBoundedStateFile(path, MAX_OWNER_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonText(text)
  if (!isOwnerRecord(parsed)) {
    throw new Error(asRefusal(`owner record ${path} is malformed`))
  }
  return { pid: parsed.pid, startTime: parsed.startTime }
}

/**
 * Removes `stateDir` when its recorded owner has died. The caller reaps the role process first, so no
 * process of the role is left running.
 */
async function removeOrphanState(stateDir: string): Promise<void> {
  const owner = await readStateOwner(stateDir)
  if (owner === undefined || (await ownerIsLive(owner))) {
    return
  }
  await rm(stateDir, { recursive: true, force: true })
}

export { makeOwnedStateDirectory, OWNER_RECORD_FILE, readStateOwner, removeOrphanState }
