/**
 * The installed plugin entries: the files the host loads, the pointer that
 * names the snapshot they load, and the two forms an entry can take.
 *
 * A snapshot entry never changes: it reads the pointer and loads the snapshot
 * it names, so the host, which reloads a plugin whenever a module it loaded
 * changes, has nothing to reload and picks a deployed snapshot up when it
 * starts again. A live entry names the checkout itself, which restores the
 * reload on every saved edit.
 */
import { mkdir, readFile, rm, rmdir } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CURRENT_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { errorCode } from "@makina/core/errorMessage.ts"
import { unlessAbsent, unlessMissing, writeFileAtomic } from "@makina/core/fsPath.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { realPathOf, type SnapshotPaths, snapshotOf } from "./snapshotStore.ts"

/** Entry files the host loads: each serves one entry module of the OpenCode package. */
const ENTRY_MODULES = ["index.ts", "tui.ts"] as const
/** The OpenCode package's folder in the checkout and in each snapshot, which holds the entry modules. */
const OPENCODE_PACKAGE = join("packages", "opencode")
/** The scheme of the module URL an entry names. */
const FILE_URL_PREFIX = "file:"

/** How each entry an install writes begins, which tells it apart from a file of anyone else's. */
const SNAPSHOT_ENTRY_HEAD = "// Snapshot entry for opencode-makina:"
const LIVE_ENTRY_COMMENT = "Live entry for opencode-makina:"
const LIVE_ENTRY_HEAD = `// ${LIVE_ENTRY_COMMENT}`
/** The error code of a directory that still holds entries, which a removal leaves in place. */
const DIRECTORY_NOT_EMPTY = "ENOTEMPTY"

/** Entry source that re-exports the default export of one module file. */
function entrySource(modulePath: string, comment: string): string {
  return `// ${comment}\nexport { default } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n`
}

/**
 * Entry source that loads the snapshot the pointer names, without naming a
 * snapshot itself. The host reloads a plugin whenever a module it loaded
 * changes, and this entry never changes: the snapshot it loads is read from
 * the pointer at load time, so a deploy is picked up when the host starts
 * again, never as a reload of the running one.
 */
function snapshotEntrySource(pointer: string, module: string): string {
  return `${SNAPSHOT_ENTRY_HEAD} the host reloads a plugin whose sources change, so this
// entry never changes; the snapshot it loads is the one the pointer names, and a deploy is
// picked up when the host starts again rather than as a reload.
import { readFileSync } from "node:fs"

const pointer = ${JSON.stringify(pointer)}
const snapshot = readFileSync(pointer, "utf8").trim()
const loaded = await import(\`\${snapshot}/${OPENCODE_PACKAGE}/${module}\`)
export default loaded.default
`
}

/** The file in the snapshot home that names the snapshot the installed entries load. */
function pointerPath(paths: SnapshotPaths): string {
  return join(paths.snapshotHome, CURRENT_SNAPSHOT)
}

/**
 * Point the installed entries at the snapshot, by naming it in the pointer and
 * writing the entries that read it. An entry whose content is unchanged is
 * left alone, so its modification time — and with it the host's decision to
 * reload the plugin — does not move.
 */
async function pointEntriesAtSnapshot(paths: SnapshotPaths, snapshot: string): Promise<void> {
  const pointer = pointerPath(paths)
  await mkdir(paths.snapshotHome, { recursive: true })
  await writeFileAtomic(pointer, `${pathToFileURL(snapshot).href}\n`)
  await mkdir(paths.entryDir, { recursive: true })
  await forEachSequentially(ENTRY_MODULES, async (name) => {
    const source = snapshotEntrySource(pointer, name)
    const entry = join(paths.entryDir, name)
    const existing = await unlessMissing(readFile(entry, "utf8"))
    if (existing === source) {
      return
    }
    await writeFileAtomic(entry, source)
  })
}

/**
 * Point the installed entries at the checkout's own OpenCode package `packageDir`, restoring the reload on every
 * saved edit.
 */
async function pointEntriesLive(paths: SnapshotPaths, packageDir: string): Promise<void> {
  await mkdir(paths.entryDir, { recursive: true })
  await forEachSequentially(ENTRY_MODULES, (name) =>
    writeFileAtomic(
      join(paths.entryDir, name),
      entrySource(
        join(packageDir, name),
        `${LIVE_ENTRY_COMMENT} edits to the checkout reload the plugin.`,
      ),
    ),
  )
}

/** The local file a specifier string literal names, or undefined when it names none (or is not a valid literal). */
function localFilePath(literal: string): string | undefined {
  try {
    const specifier = JSON.parse(literal) as unknown
    if (typeof specifier !== "string" || !specifier.startsWith(FILE_URL_PREFIX)) {
      return undefined
    }
    return fileURLToPath(specifier)
  } catch {
    return undefined
  }
}

/**
 * The snapshot the installed entries currently name, judged by real path. The
 * entries name it through the pointer, so a respelled snapshot home still
 * finds it; a pointer that names none leaves the deploy naming nothing.
 */
async function pointedSnapshots(paths: SnapshotPaths): Promise<string[]> {
  const pointer = await unlessMissing(readFile(pointerPath(paths), "utf8"))
  if (pointer === undefined) {
    return []
  }
  const literal = pointer.trim()
  if (literal === "") {
    return []
  }
  const path = localFilePath(JSON.stringify(literal))
  if (path === undefined) {
    return []
  }
  const snapshotHome = await realPathOf(paths.snapshotHome)
  const snapshot = snapshotOf(paths, await realPathOf(path), snapshotHome)
  if (snapshot === undefined) {
    return []
  }
  return [snapshot]
}

/** Which entries an install left for OpenCode: snapshot entries, live entries, partial/mixed entries, or none. */
type EntryKind = "snapshot" | "live" | "partial" | undefined

/** Detailed inspection of the OpenCode plugin entries, identifying missing or non-matching entry modules. */
async function entryKindDetails(
  paths: SnapshotPaths,
): Promise<{ readonly kind: EntryKind; readonly broken: readonly string[] }> {
  const kinds = await Promise.all(
    ENTRY_MODULES.map(async (name) => {
      const text = await unlessMissing(readFile(join(paths.entryDir, name), "utf8"))
      if (text?.startsWith(SNAPSHOT_ENTRY_HEAD) === true) {
        return { name, kind: "snapshot" as const }
      }
      if (text?.startsWith(LIVE_ENTRY_HEAD) === true) {
        return { name, kind: "live" as const }
      }
      return { name, kind: undefined }
    }),
  )
  if (kinds.every((entry) => entry.kind === "snapshot")) {
    return { kind: "snapshot", broken: [] }
  }
  if (kinds.every((entry) => entry.kind === "live")) {
    return { kind: "live", broken: [] }
  }
  if (kinds.every((entry) => entry.kind === undefined)) {
    return { kind: undefined, broken: [] }
  }
  const missing = kinds.filter((entry) => entry.kind === undefined).map((entry) => entry.name)
  if (missing.length > 0) {
    return { kind: "partial", broken: missing }
  }
  return { kind: "partial", broken: [...ENTRY_MODULES] }
}

/** The kind of makina entries the entry directory holds, or `"partial"` when incomplete/mixed. */
async function installedEntryKind(paths: SnapshotPaths): Promise<EntryKind> {
  return (await entryKindDetails(paths)).kind
}

/**
 * Removes what an install wrote for OpenCode: each entry module that is makina's own (a snapshot or live entry), the
 * pointer, and the entry directory once nothing else is in it. A file of anyone else's is left as it is. Returns the
 * entry files removed.
 */
async function removeEntries(paths: SnapshotPaths): Promise<string[]> {
  const removed: string[] = []
  await forEachSequentially(ENTRY_MODULES, async (name) => {
    const entry = join(paths.entryDir, name)
    const text = await unlessMissing(readFile(entry, "utf8"))
    if (text?.startsWith(SNAPSHOT_ENTRY_HEAD) || text?.startsWith(LIVE_ENTRY_HEAD)) {
      await rm(entry, { force: true })
      removed.push(entry)
    }
  })
  await rm(pointerPath(paths), { force: true })
  try {
    await unlessAbsent(rmdir(paths.entryDir))
  } catch (error) {
    if (errorCode(error) !== DIRECTORY_NOT_EMPTY) {
      throw error
    }
  }
  return removed
}

export {
  ENTRY_MODULES,
  entryKindDetails,
  entrySource,
  installedEntryKind,
  OPENCODE_PACKAGE,
  pointEntriesAtSnapshot,
  pointEntriesLive,
  pointedSnapshots,
  pointerPath,
  removeEntries,
  snapshotEntrySource,
}
