/** An install from an unpacked release: copied files, a name from its version and digest, and dependencies of its own. */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { pathPresent } from "@makina/core/fsPath.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { bunInstall, INSTALLED_MODULES_MARKER, releaseSource } from "../src/releaseSource.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { COMPLETE_MARKER } from "../src/snapshotStore.ts"
import {
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"
import { recordingInstaller, unpackedRelease, WORKSPACE_MANIFEST_TEXT } from "./releaseFixtures.ts"

/** How a release snapshot is named: the version, then sixteen hexadecimal digits of its digest. */
const RELEASE_SNAPSHOT_NAME = /^1\.2\.3-[0-9a-f]{16}$/u

const fixture = scratchDirectories("makina-release-source-")

test("a release snapshot copies the served files, gets the workspace manifest back and installs its dependencies inside itself", async () => {
  const paths = await unpackedRelease(fixture)
  const installer = recordingInstaller()
  const snapshot = await installSnapshot(paths, {
    source: releaseSource(paths.repository, installer.install),
  })
  expect(basename(snapshot)).toMatch(RELEASE_SNAPSHOT_NAME)
  expect(await readFile(join(snapshot, "package.json"), "utf8")).toBe(WORKSPACE_MANIFEST_TEXT)
  expect(await readFile(join(snapshot, "packages", "opencode", "index.ts"), "utf8")).toBe(
    "export default 1\n",
  )
  expect(await pathPresent(join(snapshot, "makina-workspace.json"))).toBe(false)
  expect(await pathPresent(join(snapshot, NODE_MODULES, "dependency", "index.js"))).toBe(true)
  // The install ran once, in the staging directory, before the snapshot was complete and in place.
  expect(installer.installs).toHaveLength(1)
  expect(installer.installs[0]).not.toBe(snapshot)
  expect(await pluginDirs(paths.claudeSettings)).toEqual(pluginEntries(snapshot))
  expect((await readFile(pointerPath(paths), "utf8")).trim()).toEndWith(snapshot)
})

test("the same release installed again reuses its snapshot, and any change to a served file names a new one", async () => {
  const paths = await unpackedRelease(fixture)
  const installer = recordingInstaller()
  const source = releaseSource(paths.repository, installer.install)
  const first = await installSnapshot(paths, { source })
  expect(await installSnapshot(paths, { source })).toBe(first)
  expect(installer.installs).toHaveLength(1)
  await writeFile(join(paths.repository, "packages", "opencode", "index.ts"), "export default 9\n")
  const second = await installSnapshot(paths, { source })
  expect(second).not.toBe(first)
  expect(basename(second)).toMatch(RELEASE_SNAPSHOT_NAME)
})

test("a failed dependency install leaves no snapshot and changes no entry or setting", async () => {
  const paths = await unpackedRelease(fixture)
  await writeSettings(paths, {})
  const settings = await readFile(paths.claudeSettings, "utf8")
  const source = releaseSource(paths.repository, () =>
    Promise.reject(new Error("refused: Bun could not install makina's dependencies")),
  )
  await expect(installSnapshot(paths, { source })).rejects.toThrow(
    "Bun could not install makina's dependencies",
  )
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
  expect(await deployLeftovers(paths)).toEqual([])
})

test("a release that lacks a served file or declares no version is refused before anything is written", async () => {
  const paths = await unpackedRelease(fixture)
  const source = releaseSource(paths.repository, recordingInstaller().install)
  await rm(join(paths.repository, "bun.lock"))
  await expect(installSnapshot(paths, { source })).rejects.toThrow(
    `refused: the makina release at ${paths.repository} has no bun.lock, so nothing was installed`,
  )
  expect(await deployLeftovers(paths)).toEqual([])
  const versionless = await unpackedRelease(fixture)
  await writeFile(join(versionless.repository, "package.json"), "{}\n")
  await expect(
    installSnapshot(versionless, { source: releaseSource(versionless.repository) }),
  ).rejects.toThrow("package.json declares no version, so it is no makina release")
  expect(await deployLeftovers(versionless)).toEqual([])
})

test("Bun's install that fails is a refusal quoting Bun, and the snapshot it was for is never marked complete", async () => {
  const scratch = await fixture()
  await expect(bunInstall(scratch)).rejects.toThrow(
    "refused: Bun could not install makina's dependencies, so nothing was installed (bun install --frozen-lockfile --production --ignore-scripts --backend copyfile exited",
  )
  expect(await readdir(scratch)).not.toContain(COMPLETE_MARKER)
})

test("Bun's install runs no script of the workspace manifest, whose install script is the developer deploy", async () => {
  const scratch = await fixture()
  const scripts = { install: "echo ran > ran-install", postinstall: "echo ran > ran-postinstall" }
  await writeFile(
    join(scratch, "package.json"),
    JSON.stringify({ name: "makina-workspace", private: true, scripts }),
  )
  await bunInstall(scratch)
  const written = await readdir(scratch)
  expect(written).not.toContain("ran-install")
  expect(written).not.toContain("ran-postinstall")
})

test("releaseSource with default installer copies pre-installed node_modules without re-running bun install", async () => {
  const paths = await unpackedRelease(fixture)
  await mkdir(join(paths.repository, NODE_MODULES, "dependency"), { recursive: true })
  await mkdir(join(paths.repository, NODE_MODULES, "@makina", "core"), { recursive: true })
  await writeFile(join(paths.repository, NODE_MODULES, "@makina/core/package.json"), "{}")
  await writeFile(join(paths.repository, NODE_MODULES, INSTALLED_MODULES_MARKER), "ok\n")
  await writeFile(
    join(paths.repository, NODE_MODULES, "dependency", "index.js"),
    "export default 42\n",
  )
  await writeFile(join(paths.repository, "bun.lock"), "{invalid lockfile if bun install runs")
  const snapshot = await installSnapshot(paths, {
    host: "opencode",
    source: releaseSource(paths.repository),
  })
  expect(await pathPresent(join(snapshot, NODE_MODULES, "dependency", "index.js"))).toBe(true)
})

test("releaseSource with default installer falls back to bunInstall when pre-installed node_modules lacks marker or workspace link", async () => {
  const missingMarker = await unpackedRelease(fixture)
  await mkdir(join(missingMarker.repository, NODE_MODULES, "@makina", "core"), { recursive: true })
  await writeFile(join(missingMarker.repository, "bun.lock"), "{invalid lockfile")
  await expect(
    installSnapshot(missingMarker, {
      host: "opencode",
      source: releaseSource(missingMarker.repository),
    }),
  ).rejects.toThrow("refused: Bun could not install makina's dependencies")

  const missingLink = await unpackedRelease(fixture)
  await mkdir(join(missingLink.repository, NODE_MODULES), { recursive: true })
  await writeFile(join(missingLink.repository, NODE_MODULES, INSTALLED_MODULES_MARKER), "ok\n")
  await writeFile(join(missingLink.repository, "bun.lock"), "{invalid lockfile")
  await expect(
    installSnapshot(missingLink, {
      host: "opencode",
      source: releaseSource(missingLink.repository),
    }),
  ).rejects.toThrow("refused: Bun could not install makina's dependencies")
})

test("a missing runtime entry refuses a new release before either host changes", async () => {
  const paths = await unpackedRelease(fixture)
  const missing = "packages/opencode/tui.ts"
  await rm(join(paths.repository, missing))
  const source = releaseSource(paths.repository, recordingInstaller().install)
  await expect(installSnapshot(paths, { source })).rejects.toThrow(`lacks a usable ${missing}`)
  expect(await deployLeftovers(paths)).toEqual([])
  expect(await pathPresent(paths.claudeSettings)).toBe(false)
})
