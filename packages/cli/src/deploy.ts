/**
 * The default install locations, and the developer deploy of a checkout (`bun run install`): `install` and `refresh`
 * snapshot the checkout's `HEAD` for both hosts, and `live` points both back at the checkout.
 *
 * `MAKINA_SNAPSHOT_HOME`, `MAKINA_PLUGIN_ENTRY_DIR` and `MAKINA_CLAUDE_SETTINGS` override the default locations that
 * defaultPaths reads; the tests pass their own SnapshotPaths instead, so they never reach the user's configuration.
 */
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  MAKINA_PLUGIN_ENTRY_DIR_KEY,
  MAKINA_SNAPSHOT_HOME_KEY,
  NPM_COMMAND_KEY,
  NPM_LIFECYCLE_EVENT_KEY,
} from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { claudeSettingsPath, environmentOnlyDirs, readPluginDirs } from "./claudeSettings.ts"
import { installSnapshot, pointEntriesLive } from "./snapshotInstall.ts"
import { makinaEntryJudge, type SnapshotPaths } from "./snapshotStore.ts"

/**
 * The paths a snapshot serves to a host: the packages (the guard plugin among them), and the Claude Code manifest and
 * hooks.
 */
const SERVED_PATHS = ["packages", ".claude-plugin", "hooks"] as const

/** The folder this command line runs from: a checkout, or an unpacked release, both laid out as the workspace. */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

/** The script `bun run install` runs by name, which a dependency install also runs, as a lifecycle step. */
const INSTALL_SCRIPT = "install"
/** What Bun and npm put in `npm_command` for a script run by name, and never for a lifecycle step. */
const RUN_SCRIPT_COMMAND = "run-script"

/** What the deploy says, in place of deploying, when a dependency install started it. */
const DEPENDENCY_INSTALL_NOTE =
  "makina: the dependencies are installed and no host was changed; run `bun run install` to load this checkout's HEAD in OpenCode and Claude Code"

/**
 * Whether this process is the `install` lifecycle step of a dependency install. `bun install` runs a package's
 * `install` script once it has linked the dependencies, and `bun run install` runs the same script by name; only
 * the second may deploy, so that installing dependencies never writes a snapshot, a plugin entry or a host's
 * settings. The two differ in `npm_command`, which only a run by name sets.
 */
function startedByDependencyInstall(environment: HostEnvironment = hostEnvironment()): boolean {
  return (
    environment[NPM_LIFECYCLE_EVENT_KEY] === INSTALL_SCRIPT &&
    environment[NPM_COMMAND_KEY] !== RUN_SCRIPT_COMMAND
  )
}

/** The install locations of `environment`, for the checkout or release at `repository`. */
function defaultPaths(
  environment: HostEnvironment = hostEnvironment(),
  repository: string = PACKAGE_ROOT,
): SnapshotPaths {
  return {
    repository,
    launcher: join(homedir(), ".local", "bin", "makina"),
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
 * The line that warns when the settings now override the plugin folder list of the environment, naming the folders
 * sessions stop loading; makina's own entries are never advised back, since the settings already name the plugin.
 * Judged from the settings as they were before the command wrote them.
 */
async function overriddenListWarning(paths: SnapshotPaths): Promise<string[]> {
  const judge = await makinaEntryJudge(paths)
  const listed = environmentOnlyDirs(
    await readPluginDirs(paths.claudeSettings),
    paths.environmentPluginDirs,
  )
  const judgedListed = await Promise.all(listed.map(judge))
  const overridden = listed.filter((_, index) => !judgedListed[index]?.ours)
  if (overridden.length === 0) {
    return []
  }
  return [
    `${paths.claudeSettings} now lists the Claude Code plugin folders and overrides ${CLAUDE_CODE_PLUGIN_DIRS_KEY} in your environment; add ${overridden.join(", ")} there if you want sessions to keep loading them`,
  ]
}

/**
 * Runs one deploy command and returns the lines it reports. The settings are read before the command writes them, so
 * a list in the environment that the written settings now override is reported, by install and live alike.
 */
async function runCommand(paths: SnapshotPaths, command: string | undefined): Promise<string[]> {
  if (command !== "install" && command !== "refresh" && command !== "live") {
    throw new Error("usage: bun scripts/plugin-snapshot.ts install|refresh|live")
  }
  const warning = await overriddenListWarning(paths)
  const lines: string[] = []
  if (command === "live") {
    await pointEntriesLive(paths)
    lines.push(
      `opencode-makina plugin entries and new Claude Code sessions now load ${paths.repository}`,
    )
  } else {
    const snapshot = await installSnapshot({ ...paths, cleanupWarnings: warning })
    lines.push(`opencode-makina plugin entries and new Claude Code sessions now load ${snapshot}`)
    const pending = await gitOk(paths.repository, ["status", "--porcelain", "--", ...SERVED_PATHS])
    if (pending.trim() !== "") {
      lines.push("uncommitted plugin changes were not deployed; commit them and refresh")
    }
  }
  return [...lines, ...warning]
}

export {
  DEPENDENCY_INSTALL_NOTE,
  defaultPaths,
  overriddenListWarning,
  PACKAGE_ROOT,
  runCommand,
  startedByDependencyInstall,
}
