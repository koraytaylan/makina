/** Tells a run when the makina snapshot this process loaded is no longer the one a deploy names. */
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { shortOid } from "./git.ts"

/** The file in the snapshot home that names the snapshot the installed entries load, as a file URL. */
const CURRENT_SNAPSHOT = "current"

/** Longest pointer file read: one file URL of a snapshot directory. */
const MAX_CURRENT_SNAPSHOT_BYTES = 4096

/** A snapshot directory is named by the full commit it was exported from. */
const SNAPSHOT_COMMIT = /^[0-9a-f]{40}$/u

/**
 * The snapshot directory that holds `module`, a source file directly under its `packages/core/src`,
 * or undefined when the module was loaded from a checkout, whose edits are live and never superseded.
 */
function loadedSnapshot(module: string): string | undefined {
  // Up from `src`, then `core`, then `packages`.
  const directory = resolve(dirname(module), "..", "..", "..")
  if (SNAPSHOT_COMMIT.test(basename(directory))) {
    return directory
  }
  return undefined
}

/**
 * The directory a pointer file names, or undefined when its text is not one file URL. The pointer
 * is host state another process writes, so anything else is read as no pointer at all.
 */
function pointedDirectory(pointer: string): string | undefined {
  const text = pointer.trim()
  if (!(URL.canParse(text) && new URL(text).protocol === "file:")) {
    return undefined
  }
  return resolve(fileURLToPath(text))
}

/**
 * What to tell a person whose session still runs a snapshot a later deploy replaced: a session
 * keeps the snapshot it started from, so nothing deployed since is active in it, and a run then
 * fails on defects already fixed. Undefined when this process runs the deployed snapshot, runs
 * from a checkout, or no pointer names a deployed one.
 * @param module The path of a source file directly under the loaded `packages/core/src`; this module by default.
 */
async function supersededSnapshotNotice(
  module: string = fileURLToPath(import.meta.url),
): Promise<string | undefined> {
  const loaded = loadedSnapshot(module)
  if (loaded === undefined) {
    return undefined
  }
  const pointer = await readBoundedStateFile(
    join(dirname(loaded), CURRENT_SNAPSHOT),
    MAX_CURRENT_SNAPSHOT_BYTES,
  )
  if (pointer === undefined) {
    return undefined
  }
  const deployed = pointedDirectory(pointer)
  if (deployed === undefined || deployed === loaded) {
    return undefined
  }
  let now = deployed
  if (SNAPSHOT_COMMIT.test(basename(deployed))) {
    now = `makina ${shortOid(basename(deployed))}`
  }
  return `This session runs makina ${shortOid(basename(loaded))}, the version it loaded when it started, but ${now} is deployed now. Nothing deployed since is active in this session, so this run can fail on defects that are already fixed. Start a new session to run the deployed version.`
}

export { CURRENT_SNAPSHOT, supersededSnapshotNotice }
