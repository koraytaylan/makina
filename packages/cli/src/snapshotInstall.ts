/**
 * Installs makina for the hosts a person chose by pinning them to an immutable snapshot. A host reloads a plugin
 * whenever a module it loaded changes, and a reload unloads every factory run that instance owns; loading the working
 * tree also exposes half-written edits, and a module cache keyed by file path can mix an edited module with stale
 * copies of its dependencies. Each snapshot is therefore a fresh directory named after what it holds (a commit of a
 * checkout, or a release's version and digest), so edits stay inert until the next install, the one deliberate reload
 * point, and every reload loads one consistent snapshot under new module paths.
 *
 * Claude Code is pinned by naming the snapshot directory and its guard plugin folder in `env.CLAUDE_CODE_PLUGIN_DIRS`
 * of its user settings, in place of any entry of makina's own, so a new session loads the installed snapshot while a
 * running session keeps the directory it started from. Claude Code keeps a linked plugin folder at its link path, so a
 * stable link retargeted on each install would change a running session's files; each entry is therefore the concrete
 * snapshot directory, and the prune keeps every snapshot installed or named within the last two weeks. OpenCode is
 * pinned through its plugin entries and the pointer they read (pluginEntries.ts). An install serves the hosts it was
 * asked for and leaves the other host's entries exactly as they are.
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { disposeInOrder, failAfterCleanup } from "@makina/core/dispose.ts"
import { removeBuildDirectory } from "@makina/core/execution.ts"
import {
  pathPresent,
  unlessMissing,
  writeFileAtomic,
  writeFileKeepingMode,
} from "@makina/core/fsPath.ts"

import {
  GUARD_PLUGIN_FOLDER,
  readWritablePluginDirs,
  requireCurrentSettings,
  requireListable,
  writePluginDirs,
} from "./claudeSettings.ts"
import { type HostChoice, servesHost } from "./hosts.ts"
import {
  ENTRY_MODULES,
  OPENCODE_PACKAGE,
  pointEntriesAtSnapshot,
  pointedSnapshots,
  pointerPath,
  pointEntriesLive as writeLiveEntries,
} from "./pluginEntries.ts"
import { checkoutSource, type SnapshotSource } from "./snapshotSource.ts"
import {
  COMPLETE_MARKER,
  claudeNamedSnapshots,
  judgedPluginDirs,
  pruneSnapshots,
  renewSnapshots,
  type SnapshotPaths,
  STAGING_PREFIX,
  snapshotComplete,
} from "./snapshotStore.ts"
import { requireClaudeProgram, requireLoadablePlugins } from "./snapshotValidate.ts"

/** What one install serves and where its snapshot comes from: both hosts and the checkout's `HEAD` unless named. */
interface InstallOptions {
  readonly host?: HostChoice
  readonly source?: SnapshotSource
}

/**
 * Builds the snapshot `name` of `source` in its own directory, assembled under a staging name and renamed into place,
 * so a reader never sees a partial snapshot; an existing complete snapshot of the same name is reused, and an
 * incomplete one is built again under a staging name of its own. A failed or interrupted build leaves no snapshot.
 * Returns the snapshot directory, and whether this install built it rather than reusing it.
 */
async function buildSnapshot(
  paths: SnapshotPaths,
  source: SnapshotSource,
  name: string,
): Promise<{ readonly target: string; readonly built: boolean }> {
  const target = join(paths.snapshotHome, name)
  if (await snapshotComplete(paths, target, name)) {
    // Renewed at once, so a concurrent install's prune does not take a snapshot this install is about to name.
    await renewSnapshots(paths, [target])
    return { target, built: false }
  }
  // Each build has its own staging directory, so a concurrent install of the same snapshot never removes this one.
  const staging = join(paths.snapshotHome, `${STAGING_PREFIX}${name}.${randomUUID()}`)
  await mkdir(staging, { recursive: true })
  try {
    await source.fill(staging, name)
    await writeFileAtomic(join(staging, COMPLETE_MARKER), `${name}\n`)
    return { target, built: await placeSnapshot(paths, staging, target, name) }
  } finally {
    await rm(staging, { recursive: true, force: true })
    await removeBuildDirectory(staging)
  }
}

/**
 * Moves the built `staging` snapshot to `target`. When `target` is taken, a complete snapshot there (another install
 * of the same snapshot placed it meanwhile) is used, never replaced, since hosts may already load it; an incomplete
 * one is removed and the move made again. Returns whether `staging` was moved into place.
 */
async function placeSnapshot(
  paths: SnapshotPaths,
  staging: string,
  target: string,
  name: string,
): Promise<boolean> {
  try {
    await rename(staging, target)
    return true
  } catch (error) {
    if (await snapshotComplete(paths, target, name)) {
      return false
    }
    if (!(await pathPresent(target))) {
      throw error
    }
  }
  await rm(target, { recursive: true, force: true })
  await rename(staging, target)
  return true
}

/**
 * Records the folder the Claude Code settings now name, `pluginDir`, in the snapshot home's Claude Code pointer. A
 * session reads it to learn that a later install replaced the snapshot it runs (deployedSnapshot.ts); OpenCode's
 * pointer cannot serve, since each host is installed on its own.
 */
async function recordClaudeSnapshot(paths: SnapshotPaths, pluginDir: string): Promise<void> {
  await mkdir(paths.snapshotHome, { recursive: true })
  await writeFileAtomic(
    join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT),
    `${pathToFileURL(pluginDir).href}\n`,
  )
}

/** Recompute the list after renewal and OpenCode writes, preserving intervening Claude edits.
 * A failed pointer update can restore only the settings this invocation wrote.
 */
async function pinClaude(
  paths: SnapshotPaths,
  pluginDir: string,
  previous: readonly string[],
): Promise<void> {
  const { read, others, snapshots } = await judgedPluginDirs(paths, readWritablePluginDirs)
  const added = snapshots.filter((dir) => !previous.includes(dir))
  if (added.length > 0) {
    await renewSnapshots(paths, added)
  }
  const entries = [...others, pluginDir, join(pluginDir, GUARD_PLUGIN_FOLDER)]
  if (
    entries.length === read.entries.length &&
    entries.every((entry, index) => entry === read.entries[index])
  ) {
    await requireCurrentSettings(read, read.text)
    return recordClaudeSnapshot(paths, pluginDir)
  }
  const written = await writePluginDirs(read, entries)
  try {
    await recordClaudeSnapshot(paths, pluginDir)
  } catch (error) {
    const beforeRename = () => requireCurrentSettings(read, written)
    const restore = async () => {
      if (read.text === undefined) {
        await beforeRename()
        await rm(read.file, { force: true })
      } else {
        await writeFileKeepingMode(read.file, read.text, { durable: true, beforeRename })
      }
    }
    return failAfterCleanup(error, [restore], "Claude settings")
  }
}

/** Snapshot of the OpenCode pointer and entry files before an install overwrites them. */
interface OpenCodeState {
  readonly pointer: string | undefined
  readonly entries: readonly (readonly [string, string | undefined])[]
}

/** Reads OpenCode's pointer and entries before modifying them so a later Claude failure can restore them. */
async function readOpenCodeState(paths: SnapshotPaths): Promise<OpenCodeState> {
  const pointer = await unlessMissing(readFile(pointerPath(paths), "utf8"))
  const entries = await Promise.all(
    ENTRY_MODULES.map(async (name) => {
      const content = await unlessMissing(readFile(join(paths.entryDir, name), "utf8"))
      return [name, content] as const
    }),
  )
  return { pointer, entries }
}

/** Avoid triggering a host reload for an entry the install left untouched. */
async function restoreFile(path: string, before: string | undefined): Promise<void> {
  if ((await unlessMissing(readFile(path, "utf8"))) === before) {
    return
  }
  if (before === undefined) {
    await rm(path, { force: true })
  } else {
    await writeFileAtomic(path, before)
  }
}

async function restoreOpenCodeState(paths: SnapshotPaths, state: OpenCodeState): Promise<void> {
  await disposeInOrder(
    [
      () => restoreFile(pointerPath(paths), state.pointer),
      ...state.entries.map(
        ([name, content]) =>
          () =>
            restoreFile(join(paths.entryDir, name), content),
      ),
    ],
    "OpenCode entries",
  )
}

/**
 * Removes a newly built snapshot if neither OpenCode nor Claude Code references it; fails closed when
 * settings or snapshot references are unreadable or raw settings text still mentions the snapshot.
 */
async function cleanupUnusedSnapshot(
  paths: SnapshotPaths,
  snapshot: string,
  built: boolean,
  previous: readonly string[],
): Promise<void> {
  if (!built) {
    return
  }
  try {
    const freshPointed = await pointedSnapshots(paths)
    if (previous.includes(snapshot) || freshPointed.includes(snapshot)) {
      return
    }
    const currentSettings = await claudeNamedSnapshots(paths)
    if (currentSettings !== undefined) {
      if (!currentSettings.includes(snapshot)) {
        await rm(snapshot, { recursive: true, force: true }).catch(() => undefined)
      }
      return
    }
    const rawSettings = await unlessMissing(readFile(paths.claudeSettings, "utf8"))
    if (
      rawSettings !== undefined &&
      (rawSettings.includes(snapshot) || rawSettings.includes(basename(snapshot)))
    ) {
      return
    }
    await rm(snapshot, { recursive: true, force: true }).catch(() => undefined)
  } catch {
    // Fail closed: keep the snapshot if current references or raw settings cannot be read reliably.
  }
}

/**
 * Builds the snapshot of `options.source`, pins the hosts `options.host` names to it and prunes older snapshots.
 * Everything that can refuse (a settings file, a plugin folder the list cannot hold, a snapshot that would not load in
 * Claude Code) is checked before an entry or a setting changes; a refused snapshot this install built and no host was
 * handed yet is removed.
 */
async function installSnapshot(
  paths: SnapshotPaths,
  options: InstallOptions = {},
): Promise<string> {
  const { host = "all", source = checkoutSource(paths.repository) } = options
  const claude = servesHost(host, "claude")
  const opencode = servesHost(host, "opencode")
  const name = await source.name()
  if (claude) {
    // Checked first, so a refused settings file or missing claude binary leaves the entries and the snapshot home unchanged too.
    requireListable(join(paths.snapshotHome, name))
    if (paths.validatePlugin === undefined) {
      await requireClaudeProgram()
    }
    await readWritablePluginDirs(paths.claudeSettings)
  }
  const previous = await pointedSnapshots(paths)
  const { target: snapshot, built } = await buildSnapshot(paths, source, name)
  let settings: string[] | undefined
  let rollbackOpenCode: OpenCodeState | undefined
  try {
    if (claude) {
      await requireLoadablePlugins(snapshot, paths.validatePlugin)
      settings = (await judgedPluginDirs(paths, readWritablePluginDirs)).snapshots
    } else {
      settings = await claudeNamedSnapshots(paths)
    }
    const named = [...previous, ...(settings ?? [])]
    // Renew both generations before a concurrent prune can see the old one as unreferenced.
    await renewSnapshots(paths, [snapshot, ...named])
    if (opencode) {
      rollbackOpenCode = await readOpenCodeState(paths)
      await pointEntriesAtSnapshot(paths, snapshot)
    }
    if (claude) {
      await pinClaude(paths, snapshot, named)
    }
  } catch (error) {
    const restore = async () => {
      if (rollbackOpenCode !== undefined) {
        await restoreOpenCodeState(paths, rollbackOpenCode)
      }
    }
    return failAfterCleanup(
      error,
      [restore, () => cleanupUnusedSnapshot(paths, snapshot, built, previous)],
      "snapshot install",
    )
  }
  if (settings !== undefined) {
    const keep = [snapshot, ...previous, ...settings]
    await pruneSnapshots(paths, keep)
  }
  return snapshot
}

/** Point the entries and the Claude Code settings back at the checkout, restoring the live-reload behavior. */
async function pointEntriesLive(paths: SnapshotPaths): Promise<void> {
  requireListable(paths.repository)
  const previous = await pointedSnapshots(paths)
  const { snapshots: settings } = await judgedPluginDirs(paths, readWritablePluginDirs)
  // The snapshots a host loaded until now are named as of now, renewed before the entries and settings stop naming them.
  await renewSnapshots(paths, [...previous, ...settings])
  const rollbackOpenCode = await readOpenCodeState(paths)
  try {
    await writeLiveEntries(paths, join(paths.repository, OPENCODE_PACKAGE))
    await pinClaude(paths, paths.repository, settings)
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => restoreOpenCodeState(paths, rollbackOpenCode)],
      "live install",
    )
  }
}

export { installSnapshot, placeSnapshot, pointEntriesLive }
