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
import { mkdir, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { removeBuildDirectory } from "@makina/core/execution.ts"
import {
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  MAKINA_PLUGIN_ENTRY_DIR_KEY,
  MAKINA_SNAPSHOT_HOME_KEY,
} from "@makina/core/externalKeys.ts"
import { pathPresent, writeFileAtomic } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { runShell } from "@makina/core/runShell.ts"
import {
  claudeSettingsPath,
  environmentOnlyDirs,
  GUARD_PLUGIN_FOLDER,
  readPluginDirs,
  requireListable,
  writePluginDirs,
} from "./claudeSettings.ts"
import {
  OPENCODE_PACKAGE,
  pointEntriesAtSnapshot,
  pointedSnapshots,
  pointEntriesLive as writeLiveEntries,
} from "./pluginEntries.ts"
import { linkSnapshotDependencies } from "./snapshotDependencies.ts"
import {
  COMPLETE_MARKER,
  makinaEntryJudge,
  pruneSnapshots,
  renewSnapshots,
  type SnapshotPaths,
  STAGING_PREFIX,
  snapshotComplete,
} from "./snapshotStore.ts"
import { requireLoadablePlugins } from "./snapshotValidate.ts"

/** Name of the Git archive a snapshot is extracted from. */
const ARCHIVE_NAME = "snapshot.tar"
/**
 * The paths a snapshot serves to a host: the packages (the guard plugin among them), and the Claude Code manifest and
 * hooks.
 */
const SERVED_PATHS = ["packages", ".claude-plugin", "hooks"] as const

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

/**
 * Export the committed tree of `HEAD` into its own snapshot directory, assembled
 * under a staging name and renamed into place, so a reader never sees a partial
 * snapshot; an existing complete snapshot of the same commit is reused, and an
 * incomplete one is built again under a staging name of its own. Its `node_modules` is a directory of its own, whose
 * workspace packages are the snapshot's and whose other dependencies are linked, never copied (see
 * linkSnapshotDependencies, which refuses a checkout with no installed workspace). Returns the snapshot directory.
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
    await linkSnapshotDependencies(paths.repository, staging)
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
  await pointEntriesAtSnapshot(paths, snapshot)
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
  await writeLiveEntries(paths, join(paths.repository, OPENCODE_PACKAGE))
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

export { defaultPaths, installSnapshot, placeSnapshot, pointEntriesLive, runCommand }
