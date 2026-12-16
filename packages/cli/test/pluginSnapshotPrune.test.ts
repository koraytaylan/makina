/** A deploy's prune: the snapshots it keeps for the hosts and the sessions that run from them, and those it removes. */
import { expect, test } from "bun:test"
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { basename, delimiter, join } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { SNAPSHOT_POINTERS } from "@makina/core/deployedSnapshot.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { PLUGIN_MANIFEST } from "../src/claudeSettings.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { installSnapshot, placeSnapshot, pointEntriesLive } from "../src/snapshotInstall.ts"
import { ENTRY_MODULES, OPENCODE_PACKAGE } from "../src/snapshotRuntime.ts"
import { COMPLETE_MARKER, STAGING_PREFIX } from "../src/snapshotStore.ts"
import {
  agePath,
  ageSnapshot,
  checkout,
  commitRevision,
  pluginDirs,
  pluginEntries,
  SECOND_REVISION,
  THIRD_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-plugin-snapshot-prune-")
/** A file a running host's state stands for, which no rebuild of the snapshot would make. */
const IN_USE_SENTINEL = "in-use"
/** Points every installed entry at nothing the deploys made; a test clears the settings keep with writeSettings itself. */
async function pointElsewhere(entryDir: string): Promise<void> {
  await forEachSequentially(ENTRY_MODULES, (module) =>
    writeFile(join(entryDir, module), 'export { default } from "./elsewhere.ts"\n'),
  )
}

test("a snapshot deployed within the retention is kept though nothing names it, and an older one is removed", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await commitRevision(paths.repository, SECOND_REVISION)
  const second = await installSnapshot(paths)
  await pointElsewhere(paths.entryDir)
  await writeSettings(paths, {})
  await ageSnapshot(first)
  await commitRevision(paths.repository, THIRD_REVISION)
  await installSnapshot(paths)
  const names = await readdir(paths.snapshotHome)
  expect(names).toContain(basename(second))
  expect(names).not.toContain(basename(first))
})

test("deploying a snapshot again renews its retention", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await ageSnapshot(first)
  expect(await installSnapshot(paths)).toBe(first)
  await pointElsewhere(paths.entryDir)
  await writeSettings(paths, {})
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain(basename(first))
})

test("a refresh keeps every snapshot the settings named before, however old, though the entries name none", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await commitRevision(paths.repository, SECOND_REVISION)
  const second = await installSnapshot(paths)
  // The settings name both, as a hand edit or a cut-off deploy may leave them; the entries name neither.
  await writeSettings(
    paths,
    Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, [first, second].join(delimiter)]]),
  )
  await pointElsewhere(paths.entryDir)
  await ageSnapshot(first)
  await ageSnapshot(second)
  await commitRevision(paths.repository, THIRD_REVISION)
  await installSnapshot(paths)
  const names = await readdir(paths.snapshotHome)
  expect(names).toContain(basename(first))
  expect(names).toContain(basename(second))
})

test("a refresh keeps the snapshot the pointer names, however old", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  await commitRevision(paths.repository, SECOND_REVISION)
  const second = await installSnapshot(paths)
  // The pointer names the second snapshot, and the settings name none.
  await writeSettings(paths, {})
  await ageSnapshot(second)
  await commitRevision(paths.repository, THIRD_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain(basename(second))
})

test("the snapshot the entries load is kept when the snapshot home is reached through another spelling", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  const respelled = { ...paths, snapshotHome: join(paths.repository, "..", "snapshot-link") }
  // The settings no longer name the first snapshot, and it is old, so only the entries' own keep holds it.
  await writeSettings(paths, {})
  await ageSnapshot(first)
  await symlink(paths.snapshotHome, respelled.snapshotHome)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(respelled)
  expect(await readdir(paths.snapshotHome)).toContain(basename(first))
})

test("a refresh preserves unrelated files in the snapshot home", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  await writeFile(join(paths.snapshotHome, "stray.tar"), "")
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain("stray.tar")
})

test("an incomplete snapshot directory without the completion marker is built again, never reused", async () => {
  const paths = await checkout(fixture)
  const commit = await revParse(paths.repository, "HEAD")
  // What a prune that stopped partway could leave behind.
  const partial = join(paths.snapshotHome, commit)
  await mkdir(join(partial, OPENCODE_PACKAGE), { recursive: true })
  await mkdir(join(partial, PLUGIN_MANIFEST, ".."), { recursive: true })
  await writeFile(join(partial, PLUGIN_MANIFEST), JSON.stringify({ name: "makina" }))
  const snapshot = await installSnapshot(paths)
  expect(await readFile(join(snapshot, OPENCODE_PACKAGE, "index.ts"), "utf8")).toBe(
    "export default 1\n",
  )
  expect((await readdir(join(snapshot, ".."))).toSorted(compareCodeUnits)).toEqual(
    [commit, ...SNAPSHOT_POINTERS].toSorted(compareCodeUnits),
  )
})

test("a complete snapshot built before the completion marker is kept and marked, never rebuilt in place", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  await rm(join(snapshot, COMPLETE_MARKER))
  // A file no rebuild would make, standing for the state a running host keeps in the snapshot.
  await writeFile(join(snapshot, IN_USE_SENTINEL), "")
  expect(await installSnapshot(paths)).toBe(snapshot)
  expect(await pathPresent(join(snapshot, IN_USE_SENTINEL))).toBe(true)
  expect(await pathPresent(join(snapshot, COMPLETE_MARKER))).toBe(true)
})

test("a snapshot built before the completion marker that lost its dependency directory is built again", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  await rm(join(snapshot, COMPLETE_MARKER))
  await rm(join(snapshot, NODE_MODULES), { recursive: true })
  expect(await installSnapshot(paths)).toBe(snapshot)
  expect((await lstat(join(snapshot, NODE_MODULES))).isDirectory()).toBe(true)
})

test("a snapshot built before the completion marker that lost a tracked file is built again", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  await rm(join(snapshot, COMPLETE_MARKER))
  // The dependency directory is still there; only a file of the commit's tree is missing.
  await rm(join(snapshot, OPENCODE_PACKAGE, "tui.ts"))
  expect(await installSnapshot(paths)).toBe(snapshot)
  expect(await readFile(join(snapshot, OPENCODE_PACKAGE, "tui.ts"), "utf8")).toBe(
    "export default 2\n",
  )
})

test("a refresh keeps unrelated directories and unmarked staging lookalikes", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const leftover = join(paths.snapshotHome, "leftover")
  await mkdir(leftover)
  const building = join(paths.snapshotHome, `${STAGING_PREFIX}another-commit`)
  await mkdir(building)
  await agePath(building)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  const names = await readdir(paths.snapshotHome)
  expect(names).toContain("leftover")
  expect(names).toContain(basename(building))
})

test("a snapshot a deploy replaces is kept for the retention from that deploy, however long ago it was built", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await ageSnapshot(first)
  // The second deploy replaces the first, which a session may have started from just before.
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  await pointElsewhere(paths.entryDir)
  await writeSettings(paths, {})
  await commitRevision(paths.repository, THIRD_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain(basename(first))
})

test("an entry naming a URL of another kind, or an invalid literal, is replaced and never fails the deploy", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  // Old and named by neither the settings nor, through those entries, the hosts, the first snapshot is pruned.
  await writeSettings(paths, {})
  await ageSnapshot(first)
  await writeFile(
    join(paths.entryDir, "index.ts"),
    'export { default } from "file://host/x/index.ts"\n',
  )
  await writeFile(join(paths.entryDir, "tui.ts"), 'export { default } from "\\x"\n')
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    join(paths.snapshotHome, "current"),
  )
  // The pointer named the first snapshot, so the hosts that loaded it keep it.
  expect(await readdir(paths.snapshotHome)).toContain(basename(first))
})

test("a staging directory older than the retention, left by a cut-off deploy, is removed", async () => {
  const paths = await checkout(fixture)
  const name = basename(await installSnapshot(paths))
  const abandoned = join(paths.snapshotHome, `${STAGING_PREFIX}${name}.abandoned`)
  await mkdir(abandoned)
  await writeFile(join(abandoned, COMPLETE_MARKER), `${basename(abandoned)}\n`)
  await ageSnapshot(abandoned)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).not.toContain(basename(abandoned))
})

test("a complete snapshot built before the completion marker that a host still names is marked, so its retention starts now", async () => {
  const paths = await checkout(fixture)
  const legacy = await installSnapshot(paths)
  await rm(join(legacy, COMPLETE_MARKER))
  await writeSettings(paths, {})
  await commitRevision(paths.repository, SECOND_REVISION)
  // The entries still name the legacy snapshot, so this deploy keeps it and marks it.
  await installSnapshot(paths)
  expect(await pathPresent(join(legacy, COMPLETE_MARKER))).toBe(true)
  await pointElsewhere(paths.entryDir)
  await writeSettings(paths, {})
  await commitRevision(paths.repository, THIRD_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain(basename(legacy))
})

test("live renews the retention of the snapshots it replaces", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  await ageSnapshot(first)
  await pointEntriesLive(paths)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  expect(await readdir(paths.snapshotHome)).toContain(basename(first))
})

test("a snapshot placed by another deploy of the same commit is used, never replaced, and an incomplete one is", async () => {
  const paths = await checkout(fixture)
  const commit = await revParse(paths.repository, "HEAD")
  const target = await installSnapshot(paths)
  await writeFile(join(target, IN_USE_SENTINEL), "")
  const staging = join(paths.snapshotHome, `${STAGING_PREFIX}${commit}.mine`)
  await mkdir(staging)
  await writeFile(join(staging, "built"), "")
  expect(await placeSnapshot(paths, staging, target, commit)).toBe(false)
  expect(await pathPresent(join(target, IN_USE_SENTINEL))).toBe(true)
  // An incomplete target, without its runtime files, is replaced by the built one.
  await rm(target, { recursive: true })
  await mkdir(target)
  await writeFile(join(target, COMPLETE_MARKER), `${commit}\n`)
  expect(await placeSnapshot(paths, staging, target, commit)).toBe(true)
  expect(await readdir(target)).toEqual(["built"])
})

test("a directory under the snapshot home named after no commit is replaced in the settings, never failing the deploy", async () => {
  const paths = await checkout(fixture)
  const scratchDirectory = join(paths.snapshotHome, "scratch")
  await mkdir(scratchDirectory, { recursive: true })
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, scratchDirectory]]))
  const snapshot = await installSnapshot(paths)
  expect(await pluginDirs(paths.claudeSettings)).toEqual(pluginEntries(snapshot))
})

test("pruning preserves old lookalikes with missing, mismatched and linked markers", async () => {
  const paths = await checkout(fixture)
  const { length } = basename(await installSnapshot(paths))
  const dirs = ["a", "b", "c"].map((letter) => join(paths.snapshotHome, letter.repeat(length)))
  await forEachSequentially(dirs, async (dir) => {
    await mkdir(dir)
    await writeFile(join(dir, "notes"), "keep")
  })
  const [, wrong, linked] = dirs as [string, string, string]
  await writeFile(join(wrong, COMPLETE_MARKER), `${basename(linked)}\n`)
  await ageSnapshot(wrong)
  await symlink(join(wrong, COMPLETE_MARKER), join(linked, COMPLETE_MARKER))
  await installSnapshot(paths)
  await forEachSequentially(dirs, async (dir) => {
    expect(await readFile(join(dir, "notes"), "utf8")).toBe("keep")
  })
})
