#!/usr/bin/env bun
/**
 * Pin the installed opencode plugin entries to an immutable snapshot of one
 * commit of this checkout. The host reloads a plugin whenever a module it loaded
 * changes, and a reload unloads every factory run that instance owns; loading the
 * working tree also exposes half-written edits, and a module cache keyed by file
 * path can mix an edited module with stale copies of its dependencies. Each
 * snapshot is therefore a fresh directory named after its commit, exported from
 * Git rather than copied from the working tree, so edits stay inert until
 * `refresh`, the one deliberate reload point, and every reload loads one
 * consistent commit under new module paths.
 *
 * Usage:
 *   bun scripts/plugin-snapshot.ts install   snapshot HEAD and point the entries at it
 *   bun scripts/plugin-snapshot.ts refresh   the same: snapshot HEAD and reload the plugin once
 *   bun scripts/plugin-snapshot.ts live      point the entries back at the checkout's src
 *
 * `MAKINA_SNAPSHOT_HOME` and `MAKINA_PLUGIN_ENTRY_DIR` override the default
 * locations, which tests use to stay out of the user's configuration.
 */
import { mkdir, readdir, readFile, rename, rm, symlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeBuildDirectory } from "../src/execution.ts"
import { unlessMissing, writeFileAtomic } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "../src/hostEnvironment.ts"
import { runShell } from "../src/runShell.ts"
import { forEachSequentially } from "../src/sequential.ts"

/** Entry files the host loads: each re-exports one module of the plugin source. */
const ENTRY_MODULES = ["index.ts", "tui.ts"] as const
/** Directory prefix of a snapshot being assembled; never pointed at by an entry. */
const STAGING_PREFIX = ".staging-"
/** Name of the Git archive a snapshot is extracted from. */
const ARCHIVE_NAME = "snapshot.tar"

interface SnapshotPaths {
  /** This checkout, whose committed tree the snapshot exports and whose `node_modules` it links. */
  repository: string
  /** Directory holding one snapshot directory per deployed commit. */
  snapshotHome: string
  /** Directory of the installed plugin entries the host loads. */
  entryDir: string
}

function defaultPaths(environment: HostEnvironment = hostEnvironment()): SnapshotPaths {
  return {
    repository: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    snapshotHome:
      environment.MAKINA_SNAPSHOT_HOME ??
      join(homedir(), ".local", "share", "makina", "plugin-snapshot"),
    entryDir:
      environment.MAKINA_PLUGIN_ENTRY_DIR ??
      join(homedir(), ".config", "opencode", "plugins", "makina"),
  }
}

/** Entry source that re-exports the default export of one module file. */
function entrySource(modulePath: string, comment: string): string {
  return `// ${comment}\nexport { default } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n`
}

/**
 * Export the committed tree of `HEAD` into its own snapshot directory, assembled
 * under a staging name and renamed into place, so a reader never sees a partial
 * snapshot; an existing snapshot of the same commit is reused. `node_modules` is
 * linked, never copied. Returns the snapshot directory.
 */
async function snapshotCommit(paths: SnapshotPaths): Promise<string> {
  const commit = await revParse(paths.repository, "HEAD")
  const target = join(paths.snapshotHome, commit)
  if (await unlessMissing(readdir(target))) {
    return target
  }
  const staging = join(paths.snapshotHome, `${STAGING_PREFIX}${commit}`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    const archive = join(staging, ARCHIVE_NAME)
    await gitOk(paths.repository, ["archive", "--format=tar", `--output=${archive}`, commit])
    const extracted = await runShell(staging, `tar -xf ${ARCHIVE_NAME} && rm ${ARCHIVE_NAME}`)
    if (extracted.code !== 0) {
      throw new Error(`could not extract the ${commit} snapshot: ${extracted.output}`)
    }
    await symlink(join(paths.repository, "node_modules"), join(staging, "node_modules"), "dir")
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
    await removeBuildDirectory(staging)
  }
  return target
}

/** Point each installed entry at the given source directory, replacing each entry atomically. */
async function pointEntries(
  paths: SnapshotPaths,
  sourceDir: string,
  comment: string,
): Promise<void> {
  await mkdir(paths.entryDir, { recursive: true })
  await forEachSequentially(ENTRY_MODULES, (name) =>
    writeFileAtomic(join(paths.entryDir, name), entrySource(join(sourceDir, name), comment)),
  )
}

/** The snapshot directory the installed server entry currently names, if any. */
async function pointedSnapshot(paths: SnapshotPaths): Promise<string | undefined> {
  const entry = await unlessMissing(readFile(join(paths.entryDir, ENTRY_MODULES[0]), "utf8"))
  const home = pathToFileURL(paths.snapshotHome).href
  const match = entry?.split("\n").find((line) => line.includes(`${home}/`))
  const from = match?.indexOf(`${home}/`)
  if (match === undefined || from === undefined) {
    return undefined
  }
  const [name] = match.slice(from + home.length + 1).split("/")
  if (!name) {
    return undefined
  }
  return join(paths.snapshotHome, name)
}

/**
 * Remove every snapshot directory except the ones to keep: the new snapshot and
 * the one the entries named before it, which the host may still be unloading.
 */
async function pruneSnapshots(paths: SnapshotPaths, keep: readonly string[]): Promise<void> {
  const stale = (await readdir(paths.snapshotHome))
    .map((name) => join(paths.snapshotHome, name))
    .filter((path) => !keep.includes(path))
  await Promise.all(stale.map((path) => rm(path, { recursive: true, force: true })))
}

/** Snapshot `HEAD`, pin the entries to it and prune older snapshots. */
async function installSnapshot(paths: SnapshotPaths): Promise<string> {
  const previous = await pointedSnapshot(paths)
  const snapshot = await snapshotCommit(paths)
  await pointEntries(
    paths,
    join(snapshot, "src"),
    "Snapshot entry for opencode-makina: checkout edits reach the host only through plugin-snapshot refresh.",
  )
  const keep = [snapshot, previous].filter((path): path is string => path !== undefined)
  await pruneSnapshots(paths, keep)
  return snapshot
}

/** Point the entries back at the checkout, restoring the live-reload behavior. */
async function pointEntriesLive(paths: SnapshotPaths): Promise<void> {
  await pointEntries(
    paths,
    join(paths.repository, "src"),
    "Live entry for opencode-makina: edits to the checkout reload the plugin.",
  )
}

async function main(argv: readonly string[]): Promise<void> {
  const paths = defaultPaths()
  const [command] = argv
  if (command === "install" || command === "refresh") {
    const snapshot = await installSnapshot(paths)
    const pending = await gitOk(paths.repository, ["status", "--porcelain", "--", "src"])
    process.stdout.write(`opencode-makina plugin entries now load ${snapshot}\n`)
    if (pending.trim() !== "") {
      process.stdout.write("uncommitted src changes were not deployed; commit them and refresh\n")
    }
  } else if (command === "live") {
    await pointEntriesLive(paths)
  } else {
    throw new Error("usage: bun scripts/plugin-snapshot.ts install|refresh|live")
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}

export type { SnapshotPaths }
export { defaultPaths, ENTRY_MODULES, installSnapshot, pointEntriesLive, snapshotCommit }
