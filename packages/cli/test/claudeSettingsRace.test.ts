import { expect, spyOn, test } from "bun:test"
import { readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { uninstallHosts } from "../src/uninstall.ts"
import {
  checkout,
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-settings-race-")
const OTHER = "/other/plugin"
const EDIT = JSON.stringify({
  model: "updated",
  theme: "dark",
  env: { [CLAUDE_CODE_PLUGIN_DIRS_KEY]: OTHER },
})

test("install merges a settings edit made during snapshot renewal", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const store = await import("../src/snapshotStore.ts")
  const renew = store.renewSnapshots
  const spy = spyOn(store, "renewSnapshots").mockImplementationOnce(async (...args) => {
    await renew(...args)
    await writeFile(paths.claudeSettings, EDIT)
  })
  try {
    const snapshot = await installSnapshot(paths)
    expect(JSON.parse(await readFile(paths.claudeSettings, "utf8"))).toMatchObject({
      model: "updated",
      theme: "dark",
    })
    expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER, ...pluginEntries(snapshot)])
  } finally {
    spy.mockRestore()
  }
})

test("an edit during the Claude settings write refuses installation and keeps the newer settings", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const files = await import("@makina/core/fsPath.ts")
  const write = files.writeFileKeepingMode
  const spy = spyOn(files, "writeFileKeepingMode").mockImplementationOnce(async (...args) => {
    await writeFile(paths.claudeSettings, EDIT)
    await write(...args)
  })
  try {
    await expect(installSnapshot(paths)).rejects.toThrow("changed")
    expect(await readFile(paths.claudeSettings, "utf8")).toBe(EDIT)
    expect(await deployLeftovers(paths)).toEqual([])
  } finally {
    spy.mockRestore()
  }
})

test("a failed Claude pointer write cannot roll back a later settings edit", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const files = await import("@makina/core/fsPath.ts")
  const write = files.writeFileAtomic
  const spy = spyOn(files, "writeFileAtomic").mockImplementation(async (file, ...args) => {
    if (file === join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT)) {
      await writeFile(paths.claudeSettings, EDIT)
      throw new Error("pointer failure")
    }
    await write(file, ...args)
  })
  try {
    await expect(installSnapshot(paths)).rejects.toThrow("pointer failure")
    expect(await readFile(paths.claudeSettings, "utf8")).toBe(EDIT)
    expect(await deployLeftovers(paths)).toEqual([])
  } finally {
    spy.mockRestore()
  }
})

test("a settings link retargeted before replacement leaves both files intact", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const first = `${paths.claudeSettings}.first`
  const second = `${paths.claudeSettings}.second`
  await rename(paths.claudeSettings, first)
  await writeFile(second, original)
  await symlink(first, paths.claudeSettings)
  const files = await import("@makina/core/fsPath.ts")
  const write = files.writeFileKeepingMode
  const spy = spyOn(files, "writeFileKeepingMode").mockImplementationOnce(async (...args) => {
    const replacement = `${paths.claudeSettings}.link`
    await symlink(second, replacement)
    await rename(replacement, paths.claudeSettings)
    await write(...args)
  })
  try {
    await expect(installSnapshot(paths)).rejects.toThrow("changed")
    expect(await readFile(first, "utf8")).toBe(original)
    expect(await readFile(second, "utf8")).toBe(original)
    expect(await deployLeftovers(paths)).toEqual([])
  } finally {
    spy.mockRestore()
  }
})

test("uninstall keeps both hosts intact when Claude settings change during renewal", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const before = await deployLeftovers(paths)
  const store = await import("../src/snapshotStore.ts")
  const renew = store.renewSnapshots
  const spy = spyOn(store, "renewSnapshots").mockImplementationOnce(async (...args) => {
    await renew(...args)
    await writeFile(paths.claudeSettings, EDIT)
  })
  try {
    await expect(uninstallHosts(paths, "all")).rejects.toThrow("changed")
    expect(await readFile(paths.claudeSettings, "utf8")).toBe(EDIT)
    expect(await deployLeftovers(paths)).toEqual(before)
  } finally {
    spy.mockRestore()
  }
})
