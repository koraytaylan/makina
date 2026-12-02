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
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CURRENT_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { unlessMissing, writeFileAtomic } from "@makina/core/fsPath.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { realPathOf, type SnapshotPaths, snapshotOf } from "./snapshotStore.ts"

/** Entry files the host loads: each serves one entry module of the OpenCode package. */
const ENTRY_MODULES = ["index.ts", "tui.ts"] as const
/** The OpenCode package's folder in the checkout and in each snapshot, which holds the entry modules. */
const OPENCODE_PACKAGE = join("packages", "opencode")
/** The scheme of the module URL an entry names. */
const FILE_URL_PREFIX = "file:"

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
  return `// Snapshot entry for opencode-makina: the host reloads a plugin whose sources change, so this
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
        "Live entry for opencode-makina: edits to the checkout reload the plugin.",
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

export {
  ENTRY_MODULES,
  entrySource,
  OPENCODE_PACKAGE,
  pointEntriesAtSnapshot,
  pointEntriesLive,
  pointedSnapshots,
  pointerPath,
  snapshotEntrySource,
}
