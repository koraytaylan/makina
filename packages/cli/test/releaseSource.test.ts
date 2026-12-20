/** An install from an unpacked release: copied files, a name from its version and digest, and dependencies of its own. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { lstatIfPresent, pathPresent } from "@makina/core/fsPath.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { installedVersions, MAKINA_VERSION_KEY, updateRelease } from "../src/localLauncher.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import {
  bunInstall,
  INSTALL_SCRIPT,
  INSTALLED_MODULES_MARKER,
  releaseSource,
} from "../src/releaseSource.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { COMPLETE_MARKER } from "../src/snapshotStore.ts"
import { uninstallHosts } from "../src/uninstall.ts"
import {
  ageSnapshot,
  checkout,
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"
import {
  RELEASE_VERSION,
  recordingInstaller,
  unpackedRelease,
  WORKSPACE_MANIFEST_TEXT,
} from "./releaseFixtures.ts"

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

async function localRelease() {
  const base = await unpackedRelease(fixture)
  const launcher = join(await fixture(), "makina")
  const paths = { ...base, launcher, cleanupWarnings: [] as string[] }
  const source = releaseSource(paths.repository, recordingInstaller().install)
  return { paths, source, launcher }
}

test("a named update uses that host's channel, a mixed update needs a choice, and partial uninstall keeps a working link", async () => {
  const { paths, source, launcher } = await localRelease()
  await writeFile(join(paths.repository, INSTALL_SCRIPT), 'echo "$MAKINA_VERSION $*"\n')
  const stable = await installSnapshot(paths, { host: "opencode", source })
  await writeFile(
    join(paths.repository, "package.json"),
    JSON.stringify({ version: "1.3.0-dev.23" }),
  )
  const dev = await installSnapshot(paths, { host: "claude", source })
  const before = await installedVersions(paths)
  expect(before).toEqual([`Claude Code: ${basename(dev)}`, `OpenCode: ${basename(stable)}`])
  const active = { ...paths, repository: dev }
  await withEnv({ [MAKINA_VERSION_KEY]: undefined }, async () => {
    expect(await updateRelease(active, "opencode")).toEqual([
      "latest --supervised-update install opencode",
    ])
    expect(await updateRelease(active, "claude")).toEqual([
      "develop --supervised-update install claude",
    ])
    await expect(updateRelease(active, "all")).rejects.toThrow(
      "the hosts use different release channels",
    )
  })
  await withEnv({ [MAKINA_VERSION_KEY]: "v1.2.0" }, async () => {
    expect(await updateRelease(active, "all")).toEqual(["v1.2.0 --supervised-update install all"])
  })
  expect(await installedVersions(paths)).toEqual(before)
  expect(await readlink(launcher)).toBe(join(dev, INSTALL_SCRIPT))
  await uninstallHosts(paths, "claude")
  expect(await readlink(launcher)).toBe(join(stable, INSTALL_SCRIPT))
  expect(await installedVersions(paths)).toEqual([`OpenCode: ${basename(stable)}`])
  await uninstallHosts(paths, "all")
  expect(await lstatIfPresent(launcher)).toBeUndefined()
})

test("a failed update and a refused install both keep the working release link and host pointers", async () => {
  const { paths, source, launcher } = await localRelease()
  await writeFile(join(paths.repository, INSTALL_SCRIPT), 'echo "download refused"\nexit 1\n')
  const installed = await installSnapshot(paths, { host: "opencode", source })
  const before = await installedVersions(paths)
  await expect(updateRelease({ ...paths, repository: installed }, "opencode")).rejects.toThrow(
    "makina update failed. download refused",
  )
  await writeFile(join(paths.repository, INSTALL_SCRIPT), "exit 0")
  await expect(
    installSnapshot(
      { ...paths, validatePlugin: () => Promise.resolve(["bad plugin"]) },
      { source },
    ),
  ).rejects.toThrow("bad plugin")
  expect(await readlink(launcher)).toBe(join(installed, INSTALL_SCRIPT))
  expect(await installedVersions(paths)).toEqual(before)
  expect(await pathPresent(paths.claudeSettings)).toBe(false)
})

test("release installs and uninstalls leave other files and links at the command's path alone", async () => {
  const { paths, source, launcher } = await localRelease()
  await writeFile(launcher, "unrelated")
  await installSnapshot(paths, { host: "opencode", source })
  expect(paths.cleanupWarnings.join("\n")).toContain("left it unchanged")
  expect(await readFile(launcher, "utf8")).toBe("unrelated")
  await rm(launcher)
  await symlink(paths.repository, launcher)
  paths.cleanupWarnings.length = 0
  await uninstallHosts(paths, "all")
  expect(paths.cleanupWarnings.join("\n")).toContain("left it unchanged")
  expect(await readlink(launcher)).toBe(paths.repository)
})

test("a developer deploy retains the release command and its snapshot until the final uninstall", async () => {
  const { paths, source, launcher } = await localRelease()
  const release = await installSnapshot(paths, { host: "opencode", source })
  const developer = { ...paths, repository: (await checkout(fixture)).repository }
  await installSnapshot(developer, { host: "claude" })
  await uninstallHosts(paths, "opencode")
  expect(await readlink(launcher)).toBe(join(release, INSTALL_SCRIPT))
  await ageSnapshot(release)
  await installSnapshot(developer)
  expect(await pathPresent(launcher)).toBe(true)
  await uninstallHosts(paths, "all")
  expect(await lstatIfPresent(launcher)).toBeUndefined()
})

test("missing maintenance files are restored on a reinstall of the same release", async () => {
  const { paths, source, launcher } = await localRelease()
  const snapshot = await installSnapshot(paths, { host: "opencode", source })
  await rm(join(snapshot, INSTALL_SCRIPT))
  await installSnapshot(paths, { host: "opencode", source })
  expect(await pathPresent(launcher)).toBe(true)
})

test("a launcher replaced between the two checks keeps the intervening link and no temporary link", async () => {
  const { paths, source, launcher } = await localRelease()
  const first = await installSnapshot(paths, { host: "opencode", source })
  await writeFile(join(paths.repository, INSTALL_SCRIPT), "exit 0")
  const store = await import("../src/snapshotStore.ts")
  const original = store.launcherLink
  const replacement = basename(first).replace(RELEASE_VERSION, () => "1.2.4")
  const change = spyOn(store, "launcherLink").mockImplementationOnce(async (path) => {
    const before = await original(path)
    await rm(launcher)
    await symlink(join(paths.snapshotHome, replacement, INSTALL_SCRIPT), launcher)
    return before
  })
  try {
    await installSnapshot(paths, { host: "opencode", source })
    expect(paths.cleanupWarnings.join("\n")).toContain(`${launcher} changed. Retry the install.`)
    expect(await readlink(launcher)).toContain("1.2.4-")
    expect(await readdir(dirname(launcher))).toEqual([basename(launcher)])
  } finally {
    change.mockRestore()
  }
})
