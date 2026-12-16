/**
 * Fixtures of the plugin snapshot suites: a committed, installed workspace checkout with both entry modules and its
 * later revisions, the
 * Claude Code settings writer and list reader, a path or snapshot made to look long deployed, and what a deploy left
 * behind.
 */
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import { GUARD_PLUGIN_FOLDER } from "../src/claudeSettings.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { OPENCODE_PACKAGE } from "../src/snapshotRuntime.ts"
import { COMPLETE_MARKER, RETAINED_SNAPSHOT_MS, type SnapshotPaths } from "../src/snapshotStore.ts"
import { CLAUDE_FILES, writeFiles } from "./releaseFixtures.ts"

/** Successive values the server entry module exports in each committed revision. */
const SECOND_REVISION = 2
const THIRD_REVISION = 3

/** The workspace package the fixture checkout holds: the OpenCode package with both entry modules. */
const WORKSPACE_PACKAGE = "@makina/opencode"

/**
 * A committed workspace checkout with both plugin entry modules in its OpenCode package, installed as the hoisted
 * linker installs it: a dependency directory and a relative link to the package under a scope directory. Made in a
 * directory from `fixture`, the calling suite's own scratch factory, so each suite removes what it made.
 */
async function checkout(fixture: () => Promise<string>): Promise<SnapshotPaths> {
  const scratch = await fixture()
  const repository = join(scratch, "repository")
  const opencode = join(repository, OPENCODE_PACKAGE)
  await mkdir(opencode, { recursive: true })
  await mkdir(join(repository, NODE_MODULES, "dependency"), { recursive: true })
  await mkdir(join(repository, NODE_MODULES, "@makina"), { recursive: true })
  await symlink(
    join("..", "..", OPENCODE_PACKAGE),
    join(repository, NODE_MODULES, WORKSPACE_PACKAGE),
  )
  await writeFile(join(repository, ".gitignore"), `/${NODE_MODULES}/\n`)
  await writeFile(join(opencode, "package.json"), JSON.stringify({ name: WORKSPACE_PACKAGE }))
  await writeFile(join(opencode, "index.ts"), "export default 1\n")
  await writeFile(join(opencode, "tui.ts"), "export default 2\n")
  await writeFiles(repository, {
    ...CLAUDE_FILES,
    "packages/core/package.json": JSON.stringify({ name: "@makina/core" }),
  })
  await symlink("../../packages/core", join(repository, NODE_MODULES, "@makina/core"))
  await initTestRepository(repository)
  await commitAll(repository, "chore: first")
  return {
    repository,
    snapshotHome: join(scratch, "snapshot"),
    entryDir: join(scratch, "entries"),
    claudeSettings: join(scratch, "claude", "settings.json"),
    // The load check has its own tests.
    validatePlugin: () => Promise.resolve([]),
  }
}

/** Commit one more revision of the server entry module. */
async function commitRevision(repository: string, value: number): Promise<string> {
  await writeFile(join(repository, OPENCODE_PACKAGE, "index.ts"), `export default ${value}\n`)
  await commitAll(repository, `chore: revision ${value}`)
  return revParse(repository, "HEAD")
}

/** Writes the settings file of `paths` with `env` and one other setting. */
async function writeSettings(paths: SnapshotPaths, env: Record<string, unknown>): Promise<void> {
  await mkdir(join(paths.claudeSettings, ".."), { recursive: true })
  await writeFile(paths.claudeSettings, `${JSON.stringify({ env, model: "opus" }, null, 2)}\n`)
}

/** The two entries a deploy names for the plugin folder `directory`: makina and its guard plugin. */
function pluginEntries(directory: string): string[] {
  return [directory, join(directory, GUARD_PLUGIN_FOLDER)]
}

/** The plugin folder list the settings file at `path` names. */
async function pluginDirs(path: string): Promise<string[]> {
  const settings = JSON.parse(await readFile(path, "utf8")) as { env?: Record<string, string> }
  return (settings.env?.[CLAUDE_CODE_PLUGIN_DIRS_KEY] ?? "").split(delimiter)
}

/**
 * What a deploy left behind: the installed entries and the snapshot home's contents, each name prefixed with its
 * place. A refused deploy leaves nothing; an absent directory counts as empty, any other read failure throws.
 */
async function deployLeftovers(paths: SnapshotPaths): Promise<string[]> {
  const [entries, snapshots] = await Promise.all([
    unlessMissing(readdir(paths.entryDir), []),
    unlessMissing(readdir(paths.snapshotHome), []),
  ])
  return [
    ...entries.map((name) => `entries/${name}`),
    ...snapshots.map((name) => `snapshots/${name}`),
  ]
}

/** A margin past the prune's retention, so an aged snapshot is surely older than it. */
const AGE_MARGIN_MS = 60_000

/** Sets the modification time of `path` past the prune's retention, so the prune judges it old. */
async function agePath(path: string): Promise<void> {
  const old = new Date(Date.now() - RETAINED_SNAPSHOT_MS - AGE_MARGIN_MS)
  await utimes(path, old, old)
}

/** Makes `snapshot` look last deployed or named longer ago than the prune retains it. */
function ageSnapshot(snapshot: string): Promise<void> {
  return agePath(join(snapshot, COMPLETE_MARKER))
}

export {
  agePath,
  ageSnapshot,
  checkout,
  commitRevision,
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  SECOND_REVISION,
  THIRD_REVISION,
  WORKSPACE_PACKAGE,
  writeSettings,
}
