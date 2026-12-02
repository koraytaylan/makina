/** A deploy's guard plugin entry: named beside the snapshot, recognised as makina's own, and served from the commit. */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { GUARD_PLUGIN_FOLDER, PLUGIN_MANIFEST } from "../scripts/claudeSettings.ts"
import { installSnapshot } from "../scripts/plugin-snapshot.ts"
import { pointerPath } from "../scripts/pluginEntries.ts"
import { COMPLETE_MARKER } from "../scripts/snapshotStore.ts"
import {
  ageSnapshot,
  checkout,
  commitRevision,
  pluginDirs,
  pluginEntries,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

/** Another plugin folder the user lists, which every install must keep. */
const OTHER_PLUGIN = "/home/you/mods/other"

/** The guard plugin's folder in a snapshot or checkout made before the workspace layout. */
const LEGACY_GUARD_FOLDER = "claude-guard"
/** Length of the full commit id a snapshot directory is named by. */
const COMMIT_LENGTH = 40
const LEGACY_COMMIT = "c".repeat(COMMIT_LENGTH)

const fixture = scratchDirectories("makina-plugin-snapshot-guard-")

test("an entry naming the guard plugin, in this checkout or another clone, is replaced so it never loads twice", async () => {
  const paths = await checkout(fixture)
  const withManifest = async (folder: string): Promise<string> => {
    await mkdir(join(folder, PLUGIN_MANIFEST, ".."), { recursive: true })
    await writeFile(join(folder, PLUGIN_MANIFEST), JSON.stringify({ name: "makina-guard" }))
    return folder
  }
  const own = await withManifest(join(paths.repository, GUARD_PLUGIN_FOLDER))
  const clone = await withManifest(join(paths.repository, "..", "clone", GUARD_PLUGIN_FOLDER))
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, [OTHER_PLUGIN, own, clone].join(delimiter)]]),
  )
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, ...pluginEntries(snapshot)])
})

test("the guard folder of a snapshot, and of a checkout that holds none, is judged ours and replaced", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await commitRevision(paths.repository, SECOND_REVISION)
  await writeSettings(
    paths,
    Object.fromEntries([
      [
        CLAUDE_CODE_PLUGIN_DIRS_KEY,
        [...pluginEntries(first), join(paths.repository, GUARD_PLUGIN_FOLDER)].join(delimiter),
      ],
    ]),
  )
  const second = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual(pluginEntries(second))
})

test("a deploy serves the guard plugin's folder from the commit it snapshots", async () => {
  const paths = await checkout(fixture)
  const manifest = join(paths.repository, GUARD_PLUGIN_FOLDER, PLUGIN_MANIFEST)
  await mkdir(join(manifest, ".."), { recursive: true })
  await writeFile(manifest, JSON.stringify({ name: "makina-guard" }))
  await commitRevision(paths.repository, SECOND_REVISION)
  const snapshot = await installSnapshot(paths)
  const served = join(snapshot, GUARD_PLUGIN_FOLDER, PLUGIN_MANIFEST)
  expect(JSON.parse(await readFile(served, "utf8"))).toEqual({ name: "makina-guard" })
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
  expect(await pluginDirs(paths.claudeSettings)).toEqual([another, ...pluginEntries(snapshot)])
})

test("a snapshot made before the workspace layout, and a checkout's old guard entry, are judged ours: replaced, kept while named, then pruned", async () => {
  const paths = await checkout(fixture)
  // A complete snapshot as a deploy before the workspace layout left it, with its guard plugin at its root.
  const legacy = join(paths.snapshotHome, LEGACY_COMMIT)
  await mkdir(join(legacy, LEGACY_GUARD_FOLDER, PLUGIN_MANIFEST, ".."), { recursive: true })
  await writeFile(join(legacy, COMPLETE_MARKER), `${LEGACY_COMMIT}\n`)
  await writeFile(pointerPath(paths), `${pathToFileURL(legacy).href}\n`)
  const named = [
    legacy,
    join(legacy, LEGACY_GUARD_FOLDER),
    join(paths.repository, LEGACY_GUARD_FOLDER),
  ]
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, [OTHER_PLUGIN, ...named].join(delimiter)]]),
  )
  await ageSnapshot(legacy)
  const first = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN, ...pluginEntries(first)])
  // The pointer and the settings named it until this deploy, so a host may still load it, however old.
  expect(await readdir(paths.snapshotHome)).toContain(LEGACY_COMMIT)
  await ageSnapshot(legacy)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).not.toContain(LEGACY_COMMIT)
})
