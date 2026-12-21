import { expect, test } from "bun:test"
import { constants } from "node:fs"
import { access, chmod, rm } from "node:fs/promises"
import { join } from "node:path"
import { PRIVATE_FILE_MODE, pathPresent } from "@makina/core/fsPath.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { INSTALL_SCRIPT, releaseSource } from "../src/releaseSource.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { deployLeftovers } from "./pluginSnapshotFixtures.ts"
import { recordingInstaller, unpackedRelease } from "./releaseFixtures.ts"

const fixture = scratchDirectories("makina-release-runtime-")

for (const file of [INSTALL_SCRIPT, "packages/cli/package.json", "packages/cli/src/main.ts"]) {
  test(`a reinstall restores missing ${file}`, async () => {
    const paths = { ...(await unpackedRelease(fixture)), launcher: join(await fixture(), "makina") }
    const source = releaseSource(paths.repository, recordingInstaller().install)
    const snapshot = await installSnapshot(paths, { host: "opencode", source })
    await rm(join(snapshot, file))
    await installSnapshot(paths, { host: "opencode", source })
    expect(await pathPresent(join(snapshot, file))).toBe(true)
    expect(await pathPresent(paths.launcher)).toBe(true)
  })
}

test("a reinstall restores execute permission on the local command", async () => {
  const paths = { ...(await unpackedRelease(fixture)), launcher: join(await fixture(), "makina") }
  const source = releaseSource(paths.repository, recordingInstaller().install)
  const snapshot = await installSnapshot(paths, { host: "opencode", source })
  await chmod(join(snapshot, INSTALL_SCRIPT), PRIVATE_FILE_MODE)
  await installSnapshot(paths, { host: "opencode", source })
  expect(await pathPresent(paths.launcher)).toBe(true)
  await access(paths.launcher, constants.X_OK)
})

test("a release without an executable launcher leaves both hosts unchanged", async () => {
  const paths = await unpackedRelease(fixture)
  await chmod(join(paths.repository, INSTALL_SCRIPT), PRIVATE_FILE_MODE)
  const source = releaseSource(paths.repository, recordingInstaller().install)
  await expect(installSnapshot(paths, { source })).rejects.toThrow(
    `lacks a usable ${INSTALL_SCRIPT}`,
  )
  expect(await deployLeftovers(paths)).toEqual([])
  expect(await pathPresent(paths.claudeSettings)).toBe(false)
})

test("a release missing its CLI manifest leaves both hosts unchanged", async () => {
  const paths = await unpackedRelease(fixture)
  const file = "packages/cli/package.json"
  await rm(join(paths.repository, file))
  const source = releaseSource(paths.repository, recordingInstaller().install)
  await expect(installSnapshot(paths, { source })).rejects.toThrow(`lacks a usable ${file}`)
  expect(await deployLeftovers(paths)).toEqual([])
  expect(await pathPresent(paths.claudeSettings)).toBe(false)
})
