/** Tells a run when the makina snapshot this process loaded is no longer the one a deploy names. */
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { shortOid } from "./git.ts"

/** The file in the snapshot home that names the snapshot OpenCode's installed entries load, as a file URL. */
const CURRENT_SNAPSHOT = "current"

/** The file in the snapshot home that names the snapshot the Claude Code settings name, as a file URL. */
const CURRENT_CLAUDE_SNAPSHOT = "current-claude"

/** Every pointer file of the snapshot home: one per host, since each host is installed on its own. */
const SNAPSHOT_POINTERS: readonly string[] = [CURRENT_SNAPSHOT, CURRENT_CLAUDE_SNAPSHOT]

/** Longest pointer file read: one file URL of a snapshot directory. */
const MAX_CURRENT_SNAPSHOT_BYTES = 4096

/** A snapshot exported from a checkout is named by the full commit it holds. */
const SNAPSHOT_COMMIT = /^[0-9a-f]{40}$/u

/** A snapshot installed from a release is named by its version and a digest of what it serves. */
const SNAPSHOT_RELEASE = /^\d[0-9A-Za-z.+-]*-[0-9a-f]{16}$/u

/** How a notice names the snapshot directory `name`: a commit by its short id, a release by its whole name. */
function snapshotLabel(name: string): string {
  if (SNAPSHOT_COMMIT.test(name)) {
    return shortOid(name)
  }
  return name
}

/** Whether `name` is the name of a snapshot directory, of a commit or of a release. */
function isSnapshotName(name: string): boolean {
  return SNAPSHOT_COMMIT.test(name) || SNAPSHOT_RELEASE.test(name)
}

/**
 * The snapshot directory that holds `module`, a source file directly under its `packages/core/src`,
 * or undefined when the module was loaded from a checkout, whose edits are live and never superseded.
 */
function loadedSnapshot(module: string): string | undefined {
  // Up from `src`, then `core`, then `packages`.
  const directory = resolve(dirname(module), "..", "..", "..")
  if (isSnapshotName(basename(directory))) {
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

/** The directories the pointer files of the snapshot home `home` name, each once. */
async function deployedDirectories(home: string): Promise<string[]> {
  const pointers = await Promise.all(
    SNAPSHOT_POINTERS.map((name) =>
      readBoundedStateFile(join(home, name), MAX_CURRENT_SNAPSHOT_BYTES),
    ),
  )
  const named = pointers.flatMap((pointer) => {
    if (pointer === undefined) {
      return []
    }
    return pointedDirectory(pointer) ?? []
  })
  return [...new Set(named)]
}

/** How a notice names what the pointer names: a snapshot as makina's version, anything else as its path. */
function deployedLabel(directory: string): string {
  if (isSnapshotName(basename(directory))) {
    return `makina ${snapshotLabel(basename(directory))}`
  }
  return directory
}

/**
 * What to tell a person whose session still runs a snapshot a later install replaced: a session
 * keeps the snapshot it started from, so nothing installed since is active in it, and a run then
 * fails on defects already fixed. Undefined when a host is installed to load the snapshot this
 * process runs (either host's pointer names it: each host is installed on its own, so the other
 * host's pointer may name another), when it runs from a checkout, or when no pointer names anything.
 * @param module The path of a source file directly under the loaded `packages/core/src`; this module by default.
 */
async function supersededSnapshotNotice(
  module: string = fileURLToPath(import.meta.url),
): Promise<string | undefined> {
  const loaded = loadedSnapshot(module)
  if (loaded === undefined) {
    return undefined
  }
  const deployed = await deployedDirectories(dirname(loaded))
  if (deployed.length === 0 || deployed.includes(loaded)) {
    return undefined
  }
  const now = deployed.map(deployedLabel).join(" and ")
  let verb = "is"
  if (deployed.length > 1) {
    verb = "are"
  }
  return `This session runs makina ${snapshotLabel(basename(loaded))}, the version it loaded when it started, but ${now} ${verb} deployed now. Nothing deployed since is active in this session, so this run can fail on defects that are already fixed. Start a new session to run the deployed version.`
}

export {
  CURRENT_CLAUDE_SNAPSHOT,
  CURRENT_SNAPSHOT,
  isSnapshotName,
  MAX_CURRENT_SNAPSHOT_BYTES,
  pointedDirectory,
  SNAPSHOT_COMMIT,
  SNAPSHOT_POINTERS,
  SNAPSHOT_RELEASE,
  supersededSnapshotNotice,
}
