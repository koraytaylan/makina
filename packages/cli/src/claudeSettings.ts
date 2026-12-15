/**
 * The Claude Code user settings a deploy names its snapshot in: the path list under
 * `env.CLAUDE_CODE_PLUGIN_DIRS`, whose every folder each new session loads as a
 * plugin. A deploy reads and checks the settings before it changes anything, then
 * rewrites only makina's own entries (a snapshot, this checkout or another folder of
 * makina or its guard plugin), keeping every other entry and setting, the file's permission bits
 * and a linked file's link. A file it cannot replace safely, a hard-linked one among
 * them, is refused unchanged.
 */
import { constants } from "node:fs"
import { access, mkdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"
import { errorCode } from "@makina/core/errorMessage.ts"
import {
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  CLAUDE_CONFIG_DIR_KEY,
  HOME_KEY,
  MAKINA_CLAUDE_SETTINGS_KEY,
} from "@makina/core/externalKeys.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { pathPresent, unlessMissing, writeFileKeepingMode } from "@makina/core/fsPath.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { CLAUDE_HOME_DIRECTORY } from "@makina/core/roleHomeTrees.ts"

/** The user settings file in a Claude Code configuration directory. */
const CLAUDE_SETTINGS_FILE = "settings.json"
/** A plugin folder's manifest, which names the plugin. */
const PLUGIN_MANIFEST = join(".claude-plugin", "plugin.json")
/** The folder of the guard plugin inside makina's own: Claude Code loads it as a second plugin, from its own list entry. */
const GUARD_PLUGIN_FOLDER = join("packages", "claude-guard")
/** Byte bound for a plugin manifest read to learn its name. */
const MAX_PLUGIN_MANIFEST_BYTES = 65_536
/** The prefix Claude Code expands to the home directory in a plugin folder entry. */
const HOME_PREFIX = "~/"

/** The settings as read: the file, its parsed object and env, and the plugin folder entries. */
interface PluginDirsSettings {
  readonly path: string
  readonly text: string | undefined
  readonly file: string
  readonly settings: Record<string, unknown>
  readonly env: Record<string, unknown>
  readonly entries: readonly string[]
  /** Whether the settings declare a list at all, even an empty one. */
  readonly declared: boolean
}

/** A plugin folder list's entries, each trimmed as Claude Code trims it, empty ones dropped. */
function pluginDirEntries(listed: string): string[] {
  return listed
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * The entries of `environmentList` (the list in the deploy's environment) that sessions would stop loading once the
 * settings declare a list, which overrides it: all of them when the settings declared none, else none. The list is
 * only reported, never copied: inside a Claude Code session it also holds the project's own entries.
 */
function environmentOnlyDirs(read: PluginDirsSettings, environmentList = ""): string[] {
  if (read.declared) {
    return []
  }
  return pluginDirEntries(environmentList)
}

/**
 * The Claude Code user settings file: `MAKINA_CLAUDE_SETTINGS`, else `settings.json`
 * under `CLAUDE_CONFIG_DIR`, else under `~/.claude`. An empty value counts as unset,
 * and a relative one is refused, so a deploy never writes a settings file in whatever
 * directory it happens to run from.
 */
function claudeSettingsPath(environment: HostEnvironment): string {
  const named = environment[MAKINA_CLAUDE_SETTINGS_KEY] || undefined
  const configDir = environment[CLAUDE_CONFIG_DIR_KEY] || undefined
  const path =
    named ?? join(configDir ?? join(homedir(), CLAUDE_HOME_DIRECTORY), CLAUDE_SETTINGS_FILE)
  if (!isAbsolute(path)) {
    throw new Error(`the Claude Code settings path ${path} is not absolute; makina wrote nothing`)
  }
  return path
}

/**
 * Reads the settings at `path` and checks them before anything changes. A missing
 * file reads as empty settings; one that is not a JSON object, whose `env` is not an
 * object, or whose plugin folder list is not a string, is refused unchanged. Whether
 * the file can be rewritten is not judged here (see readWritablePluginDirs).
 */
async function readPluginDirs(path: string): Promise<PluginDirsSettings> {
  // A linked settings file, its target present or not, is read and written through its link.
  const file = await canonicalPath(path)
  const text = await unlessMissing(readFile(file, "utf8"))
  const settings = parseJsonText(text ?? "{}")
  if (!isPlainRecord(settings)) {
    throw new Error(`${file} is not a JSON object; makina left it unchanged`)
  }
  // Only an absent value counts as unset; any other value of the wrong kind, null among them, is refused.
  let env: unknown = {}
  if (settings.env !== undefined) {
    ;({ env } = settings)
  }
  if (!isPlainRecord(env)) {
    throw new Error(`${file} has an env that is not an object; makina left it unchanged`)
  }
  const declared = env[CLAUDE_CODE_PLUGIN_DIRS_KEY]
  let listed: unknown = ""
  if (declared !== undefined) {
    listed = declared
  }
  if (typeof listed !== "string") {
    throw new Error(
      `${file} has a ${CLAUDE_CODE_PLUGIN_DIRS_KEY} that is not a string; makina left it unchanged`,
    )
  }
  // Claude Code trims each entry before it loads the folder, so the entries are judged trimmed too.
  return {
    path,
    text,
    file,
    settings,
    env,
    entries: pluginDirEntries(listed),
    declared: declared !== undefined,
  }
}

/**
 * {@link readPluginDirs} for a command that rewrites the list: a file that cannot be replaced is refused too (see
 * requireWritable).
 */
async function readWritablePluginDirs(path: string): Promise<PluginDirsSettings> {
  const read = await readPluginDirs(path)
  await requireWritable(read.file)
  return read
}

/**
 * Refuses, before anything changes, a plugin folder whose path holds the list's own separator, or begins or ends with
 * whitespace: the written list would split or trim it into a folder no session can load.
 */
function requireListable(path: string): void {
  if (path.includes(delimiter)) {
    throw new Error(
      `${path} contains "${delimiter}", which separates ${CLAUDE_CODE_PLUGIN_DIRS_KEY} entries; makina changed nothing`,
    )
  }
  if (path !== path.trim()) {
    throw new Error(
      `${path} begins or ends with whitespace, which Claude Code trims from each ${CLAUDE_CODE_PLUGIN_DIRS_KEY} entry; makina changed nothing`,
    )
  }
}

/**
 * Refuses, before anything changes, a settings file the atomic replacement cannot write or would detach: one whose
 * directory or file is not writable (a read-only store a configuration manager links in), or one with other hard
 * links, which a replacement would leave holding the old text.
 */
async function requireWritable(file: string): Promise<void> {
  const existing = await unlessMissing(stat(file))
  if (existing !== undefined && existing.nlink > 1) {
    throw new Error(
      `${file} has other hard links, which a replacement would leave holding the old settings; set ${CLAUDE_CODE_PLUGIN_DIRS_KEY} there yourself. Makina left it unchanged`,
    )
  }
  try {
    // A missing directory is made, so the nearest directory that exists must take it.
    await access(await nearestExisting(dirname(file)), constants.W_OK)
    if (existing !== undefined) {
      await access(file, constants.W_OK)
    }
  } catch (error) {
    throw new Error(`${file} cannot be written (${errorCode(error)}); makina left it unchanged`, {
      cause: error,
    })
  }
}

/** `directory`, or its nearest ancestor that exists. */
async function nearestExisting(directory: string): Promise<string> {
  if (await pathPresent(directory)) {
    return directory
  }
  const parent = dirname(directory)
  if (parent === directory) {
    return directory
  }
  return nearestExisting(parent)
}

/** The plugin name the manifest in folder `directory` declares, or undefined when it has none that can be read. */
async function pluginName(directory: string): Promise<string | undefined> {
  try {
    const text = await readBoundedStateFile(
      join(directory, PLUGIN_MANIFEST),
      MAX_PLUGIN_MANIFEST_BYTES,
    )
    const manifest = parseJsonText(text ?? "")
    if (isPlainRecord(manifest) && typeof manifest.name === "string") {
      return manifest.name
    }
  } catch {
    // A folder whose manifest cannot be read is judged by its path alone.
  }
  return undefined
}

/**
 * An entry as the absolute path it names, `~/` expanded and normalised so a trailing slash compares equal, or
 * undefined for a relative entry, which each session reads against its own directory and so never names makina.
 */
function entryPath(
  entry: string,
  environment: HostEnvironment = hostEnvironment(),
): string | undefined {
  if (entry.startsWith(HOME_PREFIX)) {
    return resolve(join(environment[HOME_KEY] || homedir(), entry.slice(HOME_PREFIX.length)))
  }
  if (!isAbsolute(entry)) {
    return undefined
  }
  return resolve(entry)
}

/** Check the original link target and bytes immediately before replacement, including on rollback. */
async function requireCurrentSettings(
  read: PluginDirsSettings,
  expected: string | undefined,
): Promise<void> {
  await requireWritable(read.file)
  if (
    (await canonicalPath(read.path)) !== read.file ||
    (await unlessMissing(readFile(read.file, "utf8"))) !== expected
  ) {
    throw new Error(
      `Claude Code settings at ${read.path} changed during the update. The newer settings were kept. Retry the command.`,
    )
  }
}

/**
 * Writes `entries` as the plugin folder list, keeping every other setting: the file
 * is replaced atomically and flushed, created with the old file's exact permission bits.
 * No entry at all removes the list, so the environment's list applies again as it did
 * before an install declared one.
 */
async function writePluginDirs(
  read: PluginDirsSettings,
  entries: readonly string[],
): Promise<string> {
  const { [CLAUDE_CODE_PLUGIN_DIRS_KEY]: _, ...others } = read.env
  let env: Record<string, unknown> = others
  if (entries.length > 0) {
    env = { ...read.env, [CLAUDE_CODE_PLUGIN_DIRS_KEY]: entries.join(delimiter) }
  }
  const text = `${JSON.stringify({ ...read.settings, env }, null, 2)}\n`
  await mkdir(dirname(read.file), { recursive: true })
  await writeFileKeepingMode(read.file, text, {
    durable: true,
    beforeRename: () => requireCurrentSettings(read, read.text),
  })
  return text
}

export {
  CLAUDE_SETTINGS_FILE,
  claudeSettingsPath,
  entryPath,
  environmentOnlyDirs,
  GUARD_PLUGIN_FOLDER,
  PLUGIN_MANIFEST,
  pluginName,
  readPluginDirs,
  readWritablePluginDirs,
  requireCurrentSettings,
  requireListable,
  writePluginDirs,
}
