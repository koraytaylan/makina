#!/usr/bin/env bun
/**
 * Pin the installed opencode plugin entries to a snapshot of this checkout's
 * source. The host reloads a plugin whenever a module it loaded changes, and a
 * reload unloads every factory run that instance owns; a snapshot makes edits to
 * the working tree inert until `refresh`, the one deliberate reload point.
 *
 * Usage:
 *   bun scripts/plugin-snapshot.ts install   copy src into the snapshot and point the entries at it
 *   bun scripts/plugin-snapshot.ts refresh   copy the current src into the snapshot (reloads the plugin)
 *   bun scripts/plugin-snapshot.ts live      point the entries back at the checkout's src
 *
 * `MAKINA_SNAPSHOT_HOME` and `MAKINA_PLUGIN_ENTRY_DIR` override the default
 * locations, which tests use to stay out of the user's configuration.
 */
import { cp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

/** Entry files the host loads: each re-exports one module of the plugin source. */
const ENTRY_MODULES = ["index.ts", "tui.ts"] as const

export interface SnapshotPaths {
  /** This checkout, whose `src` and `node_modules` the snapshot copies or links. */
  repository: string
  /** Directory holding the copied `src` and the `node_modules` link. */
  snapshotHome: string
  /** Directory of the installed plugin entries the host loads. */
  entryDir: string
}

export function defaultPaths(): SnapshotPaths {
  return {
    repository: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    snapshotHome:
      process.env.MAKINA_SNAPSHOT_HOME ??
      join(homedir(), ".local", "share", "makina", "plugin-snapshot"),
    entryDir:
      process.env.MAKINA_PLUGIN_ENTRY_DIR ??
      join(homedir(), ".config", "opencode", "plugins", "makina"),
  }
}

/** Entry source that re-exports the default export of one module file. */
function entrySource(modulePath: string, comment: string): string {
  return `// ${comment}\nexport { default } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n`
}

/** Copy the checkout's `src` and manifest into the snapshot; `node_modules` is linked, never copied. */
export async function refreshSnapshot(paths: SnapshotPaths): Promise<void> {
  await mkdir(paths.snapshotHome, { recursive: true })
  await rm(join(paths.snapshotHome, "src"), { recursive: true, force: true })
  await cp(join(paths.repository, "src"), join(paths.snapshotHome, "src"), { recursive: true })
  await cp(join(paths.repository, "package.json"), join(paths.snapshotHome, "package.json"))
  const link = join(paths.snapshotHome, "node_modules")
  await rm(link, { recursive: true, force: true })
  await symlink(join(paths.repository, "node_modules"), link, "dir")
}

/** Point each installed entry at the given source directory. */
async function pointEntries(
  paths: SnapshotPaths,
  sourceDir: string,
  comment: string,
): Promise<void> {
  await mkdir(paths.entryDir, { recursive: true })
  await Promise.all(
    ENTRY_MODULES.map((name) =>
      writeFile(join(paths.entryDir, name), entrySource(join(sourceDir, name), comment)),
    ),
  )
}

/** Snapshot the source and pin the entries to it. */
export async function installSnapshot(paths: SnapshotPaths): Promise<void> {
  await refreshSnapshot(paths)
  await pointEntries(
    paths,
    join(paths.snapshotHome, "src"),
    "Snapshot entry for opencode-makina: edits to the checkout reload only through plugin-snapshot refresh.",
  )
}

/** Point the entries back at the checkout, restoring the live-reload behavior. */
export async function pointEntriesLive(paths: SnapshotPaths): Promise<void> {
  await pointEntries(
    paths,
    join(paths.repository, "src"),
    "Live entry for opencode-makina: edits to the checkout reload the plugin.",
  )
}

async function main(argv: readonly string[]): Promise<void> {
  const paths = defaultPaths()
  const command = argv[0]
  if (command === "install") await installSnapshot(paths)
  else if (command === "refresh") await refreshSnapshot(paths)
  else if (command === "live") await pointEntriesLive(paths)
  else throw new Error("usage: bun scripts/plugin-snapshot.ts install|refresh|live")
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
