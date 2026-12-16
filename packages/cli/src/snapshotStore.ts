/**
 * The snapshot store a deploy keeps: where its snapshots and entries live, whether a snapshot is complete, which
 * snapshot a path names, and the prune that keeps the snapshots a host or a session may still load.
 */
import { readdir, readlink, rm, utimes } from "node:fs/promises"
import { basename, dirname, join, sep } from "node:path"
import { isSnapshotName, SNAPSHOT_COMMIT } from "@makina/core/deployedSnapshot.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import {
  lstatIfPresent,
  pathPresent,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { relativeInside } from "@makina/core/planPaths.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { entryPath, GUARD_PLUGIN_FOLDER, pluginName, readPluginDirs } from "./claudeSettings.ts"
import { NODE_MODULES } from "./snapshotDependencies.ts"
import { missingRuntimeFile } from "./snapshotRuntime.ts"
import type { PluginValidator } from "./snapshotValidate.ts"

/** The name prefix of a snapshot being assembled; never named by an entry. */
const STAGING_PREFIX = ".staging-"
/** How long a snapshot is kept after it was last deployed or named: two weeks, past any session's likely length. */
const RETAINED_SNAPSHOT_MS = 1_209_600_000
/** The guard plugin's folder before the workspace layout, which a checkout's earlier `live` entry may still name. */
const LEGACY_GUARD_PLUGIN_FOLDER = "claude-guard"
/** Names the staging directory during assembly and the completed snapshot just before publication. */
const COMPLETE_MARKER = ".makina-snapshot-complete"

/** Where a deploy reads and writes: the checkout, its snapshots, the OpenCode entries and the Claude Code settings. */
interface SnapshotPaths {
  /**
   * The checkout whose committed tree a snapshot exports and whose `node_modules` entries it links, or the release
   * directory a snapshot is copied from; either way the folder whose plugins are makina's own.
   */
  repository: string
  /** Directory holding one snapshot directory per deployed commit. */
  snapshotHome: string
  /** Directory of the installed plugin entries the host loads. */
  entryDir: string
  /** The Claude Code user settings file whose plugin folder list names the deployed snapshot. */
  claudeSettings: string
  /** The plugin folder list in the deploy's environment, reported when the settings would override it. */
  environmentPluginDirs?: string
  /** Reports the load errors of one plugin folder; Claude Code's own validator unless a test passes its own. */
  validatePlugin?: PluginValidator
  launcher?: string
  cleanupWarnings?: string[]
}

/** An exact marker is evidence of ownership, even if some runtime files were lost. */
async function markedSnapshot(target: string): Promise<boolean> {
  const marker = join(target, COMPLETE_MARKER)
  const info = await lstatIfPresent(marker)
  const expected = `${basename(target)}\n`
  return (
    info?.isFile() === true &&
    info.size === expected.length &&
    (await readBoundedStateFile(marker, expected.length)) === expected
  )
}

/** A marker records publication. The entry files and dependencies must still be present.
 * A legacy checkout export without a marker must also hold its entire committed tree.
 */
async function snapshotComplete(
  paths: SnapshotPaths,
  target: string,
  commit: string,
): Promise<boolean> {
  if (
    !(await lstatIfPresent(target))?.isDirectory() ||
    (await missingRuntimeFile(target)) !== undefined
  ) {
    return false
  }
  if (await lstatIfPresent(join(target, COMPLETE_MARKER))) {
    return markedSnapshot(target)
  }
  if (!SNAPSHOT_COMMIT.test(commit)) {
    return false
  }
  const listing = await gitOk(paths.repository, ["ls-tree", "-r", "-z", "--name-only", commit])
  const names = listing.split("\0").filter(Boolean)
  // The dependencies are no tree file, so they are checked beside them.
  const present = await Promise.all(
    [...names, NODE_MODULES].map((name) => lstatIfPresent(join(target, name))),
  )
  if (present.includes(undefined)) {
    return false
  }
  await writeFileAtomic(join(target, COMPLETE_MARKER), `${commit}\n`)
  return true
}

/**
 * The snapshot directory `path` lies in or is, if it lies under the snapshot home, judged against `home` (the
 * snapshot home as spelled, or its real path for a real `path`) and named under the snapshot home as spelled.
 */
function snapshotOf(paths: SnapshotPaths, path: string, home: string): string | undefined {
  const [name] = relativeInside(home, path)?.split(sep) ?? []
  if (name === undefined) {
    return undefined
  }
  return join(paths.snapshotHome, name)
}

/** A staging marker names the staging directory until the finished snapshot takes its final name. */
function snapshotCandidate(name: string): boolean {
  if (!name.startsWith(STAGING_PREFIX)) {
    return isSnapshotName(name)
  }
  const suffix = name.lastIndexOf(".")
  return suffix > STAGING_PREFIX.length && isSnapshotName(name.slice(STAGING_PREFIX.length, suffix))
}

/** Undefined means absent. A non-link returns its own path so it can never be claimed as a launcher. */
async function launcherLink(path: string): Promise<string | undefined> {
  const info = await lstatIfPresent(path)
  if (!info) {
    return undefined
  }
  if (info.isSymbolicLink()) {
    return readlink(path)
  }
  return path
}

/** Only an expired directory whose own marker names it belongs to this prune. */
async function pruneSnapshots(paths: SnapshotPaths, keep: readonly string[]): Promise<void> {
  const linked = paths.launcher && (await launcherLink(paths.launcher))
  const cutoff = Date.now() - RETAINED_SNAPSHOT_MS
  const entries = await unlessMissing(readdir(paths.snapshotHome, { withFileTypes: true }), [])
  await forEachSequentially(entries, async (entry) => {
    if (!(entry.isDirectory() && snapshotCandidate(entry.name))) {
      return
    }
    const path = join(paths.snapshotHome, entry.name)
    if (keep.includes(path) || (linked && path === dirname(linked))) {
      return
    }
    const marker = join(path, COMPLETE_MARKER)
    const info = await lstatIfPresent(marker)
    if (!info?.isFile() || info.mtimeMs > cutoff) {
      return
    }
    if (!(await markedSnapshot(path))) {
      return
    }
    const current = await lstatIfPresent(marker)
    if (current?.ino !== info.ino || current.ctimeMs !== info.ctimeMs || current.mtimeMs > cutoff) {
      return
    }
    await rm(marker)
    await rm(path, { recursive: true, force: true })
  })
}

/** Once host entries have changed, cleanup can only warn about the completed update. */
async function cleanupSnapshots(paths: SnapshotPaths, keep: readonly string[]): Promise<void> {
  try {
    await pruneSnapshots(paths, keep)
  } catch (error) {
    const warning = `Could not clean up old snapshots in ${paths.snapshotHome} (${errorMessage(error)}). The host changes remain in effect.`
    if (paths.cleanupWarnings) {
      paths.cleanupWarnings.push(warning)
    } else {
      appendDiagnostic(warning)
    }
  }
}

/** The real path of `path`, or `path` itself when it cannot be resolved (an unreadable directory on the way). */
async function realPathOf(path: string): Promise<string> {
  try {
    return await canonicalPath(path)
  } catch {
    return path
  }
}

/** How an entry of the plugin folder list is judged: whether it is makina's own, and the snapshot it names. */
interface EntryJudgement {
  readonly ours: boolean
  readonly snapshot: string | undefined
}

/**
 * The judge of plugin folder entries for `paths`: an entry is makina's own when its real path is this checkout or its
 * guard plugin (in its folder now or before the workspace layout), anything under the snapshot home, or another folder
 * whose manifest names either plugin (another clone, or a snapshot under another home), so neither plugin is ever
 * listed twice. A relative entry is never makina's own.
 */
async function makinaEntryJudge(
  paths: SnapshotPaths,
): Promise<(entry: string) => Promise<EntryJudgement>> {
  const guardFolder = join(paths.repository, GUARD_PLUGIN_FOLDER)
  const [repository, guard, legacyGuard, snapshotHome, ...names] = await Promise.all([
    realPathOf(paths.repository),
    realPathOf(guardFolder),
    realPathOf(join(paths.repository, LEGACY_GUARD_PLUGIN_FOLDER)),
    realPathOf(paths.snapshotHome),
    pluginName(paths.repository),
    pluginName(guardFolder),
  ])
  return async (entry) => {
    const path = entryPath(entry)
    if (path === undefined) {
      return { ours: false, snapshot: undefined }
    }
    const real = await realPathOf(path)
    const snapshot = snapshotOf(paths, real, snapshotHome)
    const named = await pluginName(real)
    const ours =
      real === repository ||
      real === guard ||
      real === legacyGuard ||
      snapshot !== undefined ||
      names.some((name) => name !== undefined && name === named)
    return { ours, snapshot }
  }
}

/**
 * Marks each of `snapshots` as named as of now, which the prune's retention counts from: the new snapshot, and the
 * ones a host loaded until this deploy replaced them. One without a marker is marked when it is a complete snapshot
 * of the commit it is named after; any other has none to renew.
 */
async function renewSnapshots(paths: SnapshotPaths, snapshots: readonly string[]): Promise<void> {
  const now = new Date()
  await Promise.all(
    snapshots.map(async (snapshot) => {
      // A snapshot built before the marker existed is marked first when it is complete, so it has a time to renew.
      if (!(await pathPresent(join(snapshot, COMPLETE_MARKER)))) {
        await snapshotComplete(paths, snapshot, basename(snapshot)).catch(() => false)
      }
      await unlessAbsent(utimes(join(snapshot, COMPLETE_MARKER), now, now))
    }),
  )
}

/**
 * The Claude Code settings' plugin folders, as `readSettings` reads them, split into makina's own and the others, and
 * the snapshots they name.
 */
async function judgedPluginDirs(paths: SnapshotPaths, readSettings = readPluginDirs) {
  const read = await readSettings(paths.claudeSettings)
  const judge = await makinaEntryJudge(paths)
  const judged = await Promise.all(read.entries.map(judge))
  return {
    read,
    ours: read.entries.filter((_, index) => judged[index]?.ours),
    others: read.entries.filter((_, index) => !judged[index]?.ours),
    snapshots: judged.flatMap(({ snapshot }) => snapshot ?? []),
  }
}

/**
 * The snapshots the Claude Code settings name, judged for a command that leaves them as they are: undefined when
 * they cannot be read, so the prune, which must keep those snapshots, is skipped.
 */
async function claudeNamedSnapshots(paths: SnapshotPaths): Promise<string[] | undefined> {
  try {
    return (await judgedPluginDirs(paths)).snapshots
  } catch {
    return undefined
  }
}

export type { SnapshotPaths }
export {
  COMPLETE_MARKER,
  claudeNamedSnapshots,
  cleanupSnapshots,
  judgedPluginDirs,
  launcherLink,
  makinaEntryJudge,
  markedSnapshot,
  pruneSnapshots,
  RETAINED_SNAPSHOT_MS,
  realPathOf,
  renewSnapshots,
  STAGING_PREFIX,
  snapshotComplete,
  snapshotOf,
}
