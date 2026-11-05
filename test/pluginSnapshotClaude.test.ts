/** A deploy's Claude Code side: the settings' plugin folder list that names the snapshot, and where those settings live. */
import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, relative } from "node:path"
import process from "node:process"
import {
  CLAUDE_SETTINGS_FILE,
  claudeSettingsPath,
  environmentOnlyDirs,
  PLUGIN_MANIFEST,
  readPluginDirs,
} from "../scripts/claudeSettings.ts"
import {
  defaultPaths,
  installSnapshot,
  pointEntriesLive,
  runCommand,
} from "../scripts/plugin-snapshot.ts"
import {
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  CLAUDE_CONFIG_DIR_KEY,
  HOME_KEY,
  MAKINA_CLAUDE_SETTINGS_KEY,
  MAKINA_PLUGIN_ENTRY_DIR_KEY,
  MAKINA_SNAPSHOT_HOME_KEY,
} from "../src/externalKeys.ts"
import { PERMISSION_MODULUS } from "../src/fsPath.ts"
import { CLAUDE_HOME_DIRECTORY } from "../src/roleHomeTrees.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { withEnv } from "./env.ts"
import { NO_ACCESS_MODE, OWNER_ALL, RUNS_AS_ROOT, scratchDirectories } from "./execution.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  pluginDirs,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

/** Another variable every install keeps. */
const KEPT_VARIABLE = "KEEP"
/** A settings file mode other than the default, which every rewrite keeps. */
const SETTINGS_MODE = 0o640
/** A umask that would strip that mode's group bits from a newly created file. */
const STRICT_UMASK = 0o077
/** Another plugin folder the user lists, which every install must keep. */
const OTHER_PLUGIN = "/home/you/mods/other"

const fixture = scratchDirectories("makina-plugin-snapshot-claude-")

test("an install names its snapshot in place of the previous one, keeping every other entry, setting and permission bit", async () => {
  const paths = await checkout(fixture)
  await writeSettings(
    paths,
    Object.fromEntries([
      [CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN],
      [KEPT_VARIABLE, "1"],
    ]),
  )
  await chmod(paths.claudeSettings, SETTINGS_MODE)
  const first = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, first])
  await commitRevision(paths.repository, SECOND_REVISION)
  const previousUmask = process.umask(STRICT_UMASK)
  let second: string
  try {
    second = await installSnapshot(paths)
  } finally {
    process.umask(previousUmask)
  }
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, second])
  const settings = JSON.parse(await readFile(paths.claudeSettings, "utf8"))
  expect(settings.model).toBe("opus")
  expect(settings.env[KEPT_VARIABLE]).toBe("1")
  expect((await stat(paths.claudeSettings)).mode % PERMISSION_MODULUS).toBe(SETTINGS_MODE)
})

test("live names the checkout in place of the snapshot, and the next install replaces the checkout again", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]))
  await installSnapshot(paths)
  await pointEntriesLive(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, paths.repository])
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, snapshot])
})

test("an entry naming a snapshot or the checkout with a trailing slash, or the home as ~, is recognised as ours, and a relative entry never is", async () => {
  const paths = await checkout(fixture)
  // The home is the checkout's parent, so a `~/` entry names the checkout wherever the suite's scratch lives.
  const home = dirname(paths.repository)
  const homeRelative = `~/${basename(paths.repository)}`
  // Relative to this process it names the checkout, but each session reads it against its own directory.
  const relativeToCheckout = relative(process.cwd(), paths.repository)
  const entries = [
    OTHER_PLUGIN,
    relativeToCheckout,
    `${paths.repository}/`,
    `${join(paths.snapshotHome, "old")}/`,
    homeRelative,
  ]
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, entries.join(delimiter)]]),
  )
  const snapshot = await withEnv({ [HOME_KEY]: home }, () => installSnapshot(paths))
  expect(await pluginDirs(paths.claudeSettings)).toEqual([
    OTHER_PLUGIN,
    relativeToCheckout,
    snapshot,
  ])
})

test("an entry with surrounding spaces, or spelled through a link to the checkout or the snapshot home, is ours", async () => {
  const paths = await checkout(fixture)
  const links = join(paths.repository, "..", "links")
  await mkdir(links)
  await symlink(paths.repository, join(links, "checkout"))
  await mkdir(paths.snapshotHome, { recursive: true })
  await symlink(paths.snapshotHome, join(links, "snapshots"))
  const entries = [
    ` ${OTHER_PLUGIN} `,
    ` ${paths.repository} `,
    join(links, "checkout"),
    join(links, "snapshots", "old"),
  ]
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, entries.join(delimiter)]]),
  )
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, snapshot])
})

test("an install creates a missing settings file, and writes a linked one through its link, present or dangling", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([snapshot])
  await forEachSequentially([true, false], async (present) => {
    const linked = await checkout(fixture)
    const target = join(linked.repository, "..", "dotfiles", "settings.json")
    await mkdir(join(target, ".."), { recursive: true })
    if (present) {
      await writeFile(target, "{}\n")
    }
    await mkdir(join(linked.claudeSettings, ".."), { recursive: true })
    await symlink(target, linked.claudeSettings)
    const linkedSnapshot = await installSnapshot(linked)
    expect((await lstat(linked.claudeSettings)).isSymbolicLink()).toBe(true)
    expect(await pluginDirs(target)).toEqual([linkedSnapshot])
  })
})

test("install and live report the environment's list that the settings they write now override", async () => {
  const base = await checkout(fixture)
  const paths = { ...base, environmentPluginDirs: OTHER_PLUGIN }
  expect((await runCommand(paths, "install")).at(-1)).toContain(`add ${OTHER_PLUGIN} there`)
  const live = { ...(await checkout(fixture)), environmentPluginDirs: OTHER_PLUGIN }
  expect((await runCommand(live, "live")).at(-1)).toContain(`add ${OTHER_PLUGIN} there`)
  // The second run finds the list the first one wrote, so nothing is overridden anymore.
  expect((await runCommand(live, "live")).join("\n")).not.toContain(OTHER_PLUGIN)
})

test("a command other than install, refresh or live is refused with its usage", async () => {
  const paths = await checkout(fixture)
  await expect(runCommand(paths, "other")).rejects.toThrow("usage:")
  expect(await deployLeftovers(paths)).toEqual([])
})

test("install reports plugin changes it did not deploy because they are not committed, its manifest and hooks too", async () => {
  const paths = await checkout(fixture)
  expect((await runCommand(paths, "install")).join("\n")).not.toContain("uncommitted")
  await forEachSequentially(
    ["src/index.ts", ".claude-plugin/plugin.json", "hooks/hooks.json"],
    async (file) => {
      const fresh = await checkout(fixture)
      await mkdir(join(fresh.repository, file, ".."), { recursive: true })
      await writeFile(join(fresh.repository, file), "edited\n")
      expect(await runCommand(fresh, "install")).toContain(
        "uncommitted plugin changes were not deployed; commit them and refresh",
      )
    },
  )
})

test("the settings path is the named file, else settings.json under CLAUDE_CONFIG_DIR or ~/.claude, and never relative", () => {
  expect(claudeSettingsPath(Object.fromEntries([[MAKINA_CLAUDE_SETTINGS_KEY, "/x/s.json"]]))).toBe(
    "/x/s.json",
  )
  expect(claudeSettingsPath(Object.fromEntries([[CLAUDE_CONFIG_DIR_KEY, "/cfg"]]))).toBe(
    "/cfg/settings.json",
  )
  const home = join(homedir(), CLAUDE_HOME_DIRECTORY, CLAUDE_SETTINGS_FILE)
  expect(claudeSettingsPath({})).toBe(home)
  expect(claudeSettingsPath(Object.fromEntries([[CLAUDE_CONFIG_DIR_KEY, ""]]))).toBe(home)
  expect(() => claudeSettingsPath(Object.fromEntries([[CLAUDE_CONFIG_DIR_KEY, "cfg"]]))).toThrow(
    "is not absolute",
  )
  expect(claudeSettingsPath(Object.fromEntries([[MAKINA_CLAUDE_SETTINGS_KEY, ""]]))).toBe(home)
  expect(() =>
    claudeSettingsPath(Object.fromEntries([[MAKINA_CLAUDE_SETTINGS_KEY, "s.json"]])),
  ).toThrow("is not absolute")
  // The named file wins over the configuration directory, which Claude Code users often export.
  expect(
    claudeSettingsPath(
      Object.fromEntries([
        [MAKINA_CLAUDE_SETTINGS_KEY, "/x/s.json"],
        [CLAUDE_CONFIG_DIR_KEY, "/cfg"],
      ]),
    ),
  ).toBe("/x/s.json")
})

test("the snapshot home and the entry directory overrides are normalised, and an empty one counts as unset", () => {
  expect(
    defaultPaths(Object.fromEntries([[MAKINA_SNAPSHOT_HOME_KEY, "/x/snap/"]])).snapshotHome,
  ).toBe("/x/snap")
  expect(defaultPaths(Object.fromEntries([[MAKINA_PLUGIN_ENTRY_DIR_KEY, ""]])).entryDir).toBe(
    defaultPaths({}).entryDir,
  )
  expect(defaultPaths(Object.fromEntries([[MAKINA_SNAPSHOT_HOME_KEY, ""]])).snapshotHome).toBe(
    defaultPaths({}).snapshotHome,
  )
  expect(
    defaultPaths(Object.fromEntries([[MAKINA_PLUGIN_ENTRY_DIR_KEY, "/x/entries/"]])).entryDir,
  ).toBe("/x/entries")
})

test("the environment's list is never copied into the settings, only reported when the settings would override it", async () => {
  const base = await checkout(fixture)
  const paths = { ...base, environmentPluginDirs: ` ${OTHER_PLUGIN} ` }
  expect(
    environmentOnlyDirs(await readPluginDirs(paths.claudeSettings), paths.environmentPluginDirs),
  ).toEqual([OTHER_PLUGIN])
  const [loaded = ""] = await runCommand(paths, "install")
  const snapshot = loaded.slice(loaded.lastIndexOf(" ") + 1)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([snapshot])
  // Once the settings declare a list, even an empty one, it already overrides the environment's.
  expect(
    environmentOnlyDirs(await readPluginDirs(paths.claudeSettings), paths.environmentPluginDirs),
  ).toEqual([])
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, ""]]))
  expect(
    environmentOnlyDirs(await readPluginDirs(paths.claudeSettings), paths.environmentPluginDirs),
  ).toEqual([])
})

// Root bypasses permission bits, so an unresolvable path cannot be made as root.
describe.skipIf(RUNS_AS_ROOT)("an unreadable directory on the way", () => {
  test("an entry whose path cannot be resolved is judged by its spelling and kept, never failing the deploy", async () => {
    const paths = await checkout(fixture)
    const locked = join(paths.repository, "..", "locked")
    await mkdir(join(locked, "inner"), { recursive: true })
    const unreadable = join(locked, "inner", "plugin")
    await chmod(locked, NO_ACCESS_MODE)
    try {
      await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, unreadable]]))
      const snapshot = await installSnapshot(paths)
      expect(await pluginDirs(paths.claudeSettings)).toEqual([unreadable, snapshot])
    } finally {
      await chmod(locked, OWNER_ALL)
    }
  })
})

test("an entry naming another folder of the same plugin, such as another clone, is replaced so it never loads twice", async () => {
  const paths = await checkout(fixture)
  const withManifest = async (folder: string, name: string): Promise<string> => {
    await mkdir(join(folder, PLUGIN_MANIFEST, ".."), { recursive: true })
    await writeFile(join(folder, PLUGIN_MANIFEST), JSON.stringify({ name }))
    return folder
  }
  await withManifest(paths.repository, "makina")
  const clone = await withManifest(join(paths.repository, "..", "other-clone"), "makina")
  // A folder of another plugin, with a manifest of its own, stays.
  const another = await withManifest(join(paths.repository, "..", "another-plugin"), "another")
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, [another, clone].join(delimiter)]]),
  )
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([another, snapshot])
})

test("the environment's list is reported without makina's own entries, which the settings already name once", async () => {
  const base = await checkout(fixture)
  const paths = {
    ...base,
    environmentPluginDirs: [OTHER_PLUGIN, base.repository].join(delimiter),
  }
  const report = (await runCommand(paths, "install")).at(-1) ?? ""
  expect(report).toContain(`add ${OTHER_PLUGIN} there`)
  expect(report).not.toContain(base.repository)
})
