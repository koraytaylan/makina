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
 *   bun scripts/plugin-snapshot.ts live      point the entries and the Claude Code settings back at the checkout
 *
 * Claude Code loads the same snapshot: each install names the snapshot directory and
 * its guard plugin folder in `env.CLAUDE_CODE_PLUGIN_DIRS` of the Claude Code user
 * settings in place of any absolute or `~/` entry naming a snapshot, this checkout or
 * another folder of either plugin (`live` names the checkout's two folders there
 * instead), so a new session loads the deployed commit while a running session keeps
 * the directory it started from.
 * Claude Code keeps a linked plugin folder at its link path, so a stable link
 * retargeted on each deploy would change a running session's files; each entry is
 * therefore the concrete snapshot directory, and the prune keeps every snapshot
 * deployed or named within the last two weeks, which a session started from it may still use.
 *
 * `MAKINA_SNAPSHOT_HOME`, `MAKINA_PLUGIN_ENTRY_DIR` and `MAKINA_CLAUDE_SETTINGS`
 * override the default locations that defaultPaths reads; the tests pass their own
 * SnapshotPaths instead, so they never reach the user's configuration.
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, symlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeBuildDirectory } from "../src/execution.ts"
import {
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  MAKINA_PLUGIN_ENTRY_DIR_KEY,
  MAKINA_SNAPSHOT_HOME_KEY,
} from "../src/externalKeys.ts"
import { pathPresent, unlessMissing, writeFileAtomic } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "../src/hostEnvironment.ts"
import { runShell } from "../src/runShell.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  claudeSettingsPath,
  environmentOnlyDirs,
  GUARD_PLUGIN_FOLDER,
  readPluginDirs,
  requireListable,
  writePluginDirs,
} from "./claudeSettings.ts"
import {
  COMPLETE_MARKER,
  makinaEntryJudge,
  NODE_MODULES,
  pruneSnapshots,
  realPathOf,
  renewSnapshots,
  type SnapshotPaths,
  STAGING_PREFIX,
  snapshotComplete,
  snapshotOf,
} from "./snapshotStore.ts"
import { requireLoadablePlugins } from "./snapshotValidate.ts"

/** Entry files the host loads: each re-exports one module of the plugin source. */
const ENTRY_MODULES = ["index.ts", "tui.ts"] as const
/** Name of the Git archive a snapshot is extracted from. */
const ARCHIVE_NAME = "snapshot.tar"
/** The paths a snapshot serves to a host: the sources, and the Claude Code manifest, hooks and guard plugin it loads. */
const SERVED_PATHS = ["src", ".claude-plugin", "hooks", GUARD_PLUGIN_FOLDER] as const
/** The scheme of the module URL entrySource writes. */
const FILE_URL_PREFIX = "file:"
/** The module specifier an entry re-exports, as the JSON string literal entrySource writes. */
const ENTRY_SPECIFIER = /^export \{ default \} from ("[^"\n]*")$/mu

function defaultPaths(environment: HostEnvironment = hostEnvironment()): SnapshotPaths {
  return {
    repository: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    snapshotHome: resolve(
      environment[MAKINA_SNAPSHOT_HOME_KEY] ||
        join(homedir(), ".local", "share", "makina", "plugin-snapshot"),
    ),
    entryDir: resolve(
      environment[MAKINA_PLUGIN_ENTRY_DIR_KEY] ||
        join(homedir(), ".config", "opencode", "plugins", "makina"),
    ),
    claudeSettings: claudeSettingsPath(environment),
    environmentPluginDirs: environment[CLAUDE_CODE_PLUGIN_DIRS_KEY],
  }
}

/** Entry source that re-exports the default export of one module file. */
function entrySource(modulePath: string, comment: string): string {
  return `// ${comment}\nexport { default } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n`
}

/**
 * Export the committed tree of `HEAD` into its own snapshot directory, assembled
 * under a staging name and renamed into place, so a reader never sees a partial
 * snapshot; an existing complete snapshot of the same commit is reused, and an
 * incomplete one is built again under a staging name of its own. `node_modules` is linked, never copied. Returns
 * the snapshot directory.
 */
async function snapshotCommit(paths: SnapshotPaths): Promise<string> {
  const commit = await revParse(paths.repository, "HEAD")
  const target = join(paths.snapshotHome, commit)
  if (await snapshotComplete(paths, target, commit)) {
    // Renewed at once, so a concurrent deploy's prune does not take a snapshot this deploy is about to name.
    await renewSnapshots(paths, [target])
    return target
  }
  // Each build has its own staging directory, so a concurrent deploy of the same commit never removes this one.
  const staging = join(paths.snapshotHome, `${STAGING_PREFIX}${commit}.${randomUUID()}`)
  await mkdir(staging, { recursive: true })
  try {
    const archive = join(staging, ARCHIVE_NAME)
    await gitOk(paths.repository, ["archive", "--format=tar", `--output=${archive}`, commit])
    const extracted = await runShell(staging, `tar -xf ${ARCHIVE_NAME} && rm ${ARCHIVE_NAME}`)
    if (extracted.code !== 0) {
      throw new Error(`could not extract the ${commit} snapshot: ${extracted.output}`)
    }
    await symlink(join(paths.repository, NODE_MODULES), join(staging, NODE_MODULES), "dir")
    await writeFileAtomic(join(staging, COMPLETE_MARKER), `${commit}\n`)
    await placeSnapshot(paths, staging, target, commit)
  } finally {
    await rm(staging, { recursive: true, force: true })
    await removeBuildDirectory(staging)
  }
  return target
}

/**
 * Moves the built `staging` snapshot to `target`. When `target` is taken, a complete snapshot there (another deploy
 * of the same commit placed it meanwhile) is used, never replaced, since hosts may already load it; an incomplete one
 * is removed and the move made again.
 */
async function placeSnapshot(
  paths: SnapshotPaths,
  staging: string,
  target: string,
  commit: string,
): Promise<void> {
  try {
    await rename(staging, target)
    return
  } catch (error) {
    if (await snapshotComplete(paths, target, commit)) {
      return
    }
    if (!(await pathPresent(target))) {
      throw error
    }
  }
  await rm(target, { recursive: true, force: true })
  await rename(staging, target)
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

/** The snapshot directories the installed entries currently name, each judged by real path. */
async function pointedSnapshots(paths: SnapshotPaths): Promise<string[]> {
  const snapshotHome = await realPathOf(paths.snapshotHome)
  const named = await Promise.all(
    ENTRY_MODULES.map(async (module) => {
      const entry = await unlessMissing(readFile(join(paths.entryDir, module), "utf8"))
      const literal = ENTRY_SPECIFIER.exec(entry ?? "")?.[1]
      if (literal === undefined) {
        return
      }
      // An entry written by hand may name a relative module or a URL of another kind; only a local file URL names a
      // snapshot, and an entry that names none is replaced by this deploy all the same.
      const path = localFilePath(literal)
      if (path === undefined) {
        return
      }
      // Judged by real path, as the settings entries are, so a respelled snapshot home still finds it.
      return snapshotOf(paths, await realPathOf(path), snapshotHome)
    }),
  )
  return named.filter((snapshot): snapshot is string => snapshot !== undefined)
}

/**
 * Plans naming `pluginDir` and its guard plugin in the Claude Code settings' plugin folder list in place of every
 * entry of makina's own (a snapshot, this checkout or another folder of either plugin), keeping every other entry:
 * `previous` is every snapshot a replaced entry named, and `write` writes the list. The settings are read again here,
 * after the snapshot was built, so an edit Claude Code made to them since the first check survives the write.
 */
async function planClaudeSettings(
  paths: SnapshotPaths,
  pluginDir: string,
): Promise<{ previous: string[]; write: () => Promise<void> }> {
  const read = await readPluginDirs(paths.claudeSettings)
  const judge = await makinaEntryJudge(paths)
  const judged = await Promise.all(read.entries.map(judge))
  const entries = [
    ...read.entries.filter((_, index) => !judged[index]?.ours),
    pluginDir,
    join(pluginDir, GUARD_PLUGIN_FOLDER),
  ]
  return {
    previous: judged.flatMap(({ snapshot }) => snapshot ?? []),
    write: async () => {
      if (entries.join() !== read.entries.join()) {
        await writePluginDirs(read, entries)
      }
    },
  }
}

/** Snapshot `HEAD`, pin the entries and the Claude Code settings to it and prune older snapshots. */
async function installSnapshot(paths: SnapshotPaths): Promise<string> {
  // Checked first, so a refused settings file leaves the entries and the snapshot home unchanged too.
  requireListable(join(paths.snapshotHome, await revParse(paths.repository, "HEAD")))
  await readPluginDirs(paths.claudeSettings)
  const previous = await pointedSnapshots(paths)
  const snapshot = await snapshotCommit(paths)
  const settings = await planClaudeSettings(paths, snapshot)
  await requireLoadablePlugins(snapshot, paths.snapshotHome, paths.validatePlugin).catch(
    async (error: unknown) => {
      // A snapshot no host was handed yet goes with the refusal; one a host may load stays for the prune.
      if (![...previous, ...settings.previous].includes(snapshot)) {
        await rm(snapshot, { recursive: true, force: true })
      }
      throw error
    },
  )
  // The new snapshot and the ones a host loaded until now are named as of now, which retention counts from; renewed
  // before the entries and settings stop naming them, so a concurrent deploy's prune never finds them unnamed and old.
  const keep = [snapshot, ...previous, ...settings.previous]
  await renewSnapshots(paths, keep)
  await pointEntries(
    paths,
    join(snapshot, "src"),
    "Snapshot entry for opencode-makina: checkout edits reach the host only through plugin-snapshot refresh.",
  )
  await settings.write()
  await pruneSnapshots(paths, keep)
  return snapshot
}

/** Point the entries and the Claude Code settings back at the checkout, restoring the live-reload behavior. */
async function pointEntriesLive(paths: SnapshotPaths): Promise<void> {
  requireListable(paths.repository)
  await readPluginDirs(paths.claudeSettings)
  const previous = await pointedSnapshots(paths)
  const settings = await planClaudeSettings(paths, paths.repository)
  // The snapshots a host loaded until now are named as of now, renewed before the entries and settings stop naming them.
  await renewSnapshots(paths, [...previous, ...settings.previous])
  await pointEntries(
    paths,
    join(paths.repository, "src"),
    "Live entry for opencode-makina: edits to the checkout reload the plugin.",
  )
  await settings.write()
}

/**
 * Runs one command and returns the lines it reports. The settings are read before the command writes them, so a
 * list in the environment that the written settings now override is reported, by install and live alike.
 */
async function runCommand(paths: SnapshotPaths, command: string | undefined): Promise<string[]> {
  if (command !== "install" && command !== "refresh" && command !== "live") {
    throw new Error("usage: bun scripts/plugin-snapshot.ts install|refresh|live")
  }
  // Makina's own entries are never advised back: the written settings already name the plugin once.
  const judge = await makinaEntryJudge(paths)
  const listed = environmentOnlyDirs(
    await readPluginDirs(paths.claudeSettings),
    paths.environmentPluginDirs,
  )
  const judgedListed = await Promise.all(listed.map(judge))
  const overridden = listed.filter((_, index) => !judgedListed[index]?.ours)
  const lines: string[] = []
  if (command === "live") {
    await pointEntriesLive(paths)
    lines.push(
      `opencode-makina plugin entries and new Claude Code sessions now load ${paths.repository}`,
    )
  } else {
    const snapshot = await installSnapshot(paths)
    lines.push(`opencode-makina plugin entries and new Claude Code sessions now load ${snapshot}`)
    const pending = await gitOk(paths.repository, ["status", "--porcelain", "--", ...SERVED_PATHS])
    if (pending.trim() !== "") {
      lines.push("uncommitted plugin changes were not deployed; commit them and refresh")
    }
  }
  if (overridden.length > 0) {
    lines.push(
      `${paths.claudeSettings} now lists the Claude Code plugin folders and overrides ${CLAUDE_CODE_PLUGIN_DIRS_KEY} in your environment; add ${overridden.join(", ")} there if you want sessions to keep loading them`,
    )
  }
  return lines
}

if (import.meta.main) {
  const lines = await runCommand(defaultPaths(), process.argv[2])
  process.stdout.write(lines.map((line) => `${line}\n`).join(""))
}

export { defaultPaths, ENTRY_MODULES, installSnapshot, placeSnapshot, pointEntriesLive, runCommand }
