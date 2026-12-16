import { expect, spyOn, test } from "bun:test"
import { readFile, readlink, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { pathToFileURL } from "node:url"
import { shellQuote } from "@makina/core/execution.ts"
import { pathPresent, unlessMissing } from "@makina/core/fsPath.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { rejectionOf } from "@makina/core/test/httpServer.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { installSnapshot, pointEntriesLive } from "../src/snapshotInstall.ts"
import { ENTRY_MODULES } from "../src/snapshotRuntime.ts"
import type { SnapshotPaths } from "../src/snapshotStore.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  SECOND_REVISION,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-install-race-")

async function competingUpdates(paths: SnapshotPaths) {
  const snapshotModule = pathToFileURL(join(import.meta.dir, "../src/snapshotInstall.ts")).href
  const uninstallModule = pathToFileURL(join(import.meta.dir, "../src/uninstall.ts")).href
  const alias = `${paths.entryDir}-alias`
  await symlink(paths.entryDir, alias)
  const commands = [
    [snapshotModule, "installSnapshot", paths, ', { host: "opencode" }'],
    [snapshotModule, "pointEntriesLive", paths, ""],
    [
      uninstallModule,
      "uninstallHosts",
      { ...paths, snapshotHome: `${paths.snapshotHome}-other`, entryDir: alias },
      ', "opencode"',
    ],
    [
      uninstallModule,
      "uninstallHosts",
      { ...paths, snapshotHome: `${paths.snapshotHome}-claude` },
      ', "claude"',
    ],
  ] as const
  return Promise.all(
    commands.map(([module, command, locations, options]) => {
      const script = `import { ${command} } from ${JSON.stringify(module)}; await ${command}(${JSON.stringify(locations)}${options})`
      return sh(process.cwd(), `${shellQuote(process.execPath)} -e ${shellQuote(script)}`)
    }),
  )
}

test(
  "install, live deploy and uninstall cannot change shared destinations during another install's rollback",
  async () => {
    const paths = await checkout(fixture)
    const settingsWrite = Promise.withResolvers<void>()
    const failWrite = Promise.withResolvers<void>()
    const files = await import("@makina/core/fsPath.ts")
    const spy = spyOn(files, "writeFileKeepingMode").mockImplementationOnce(async () => {
      settingsWrite.resolve()
      await within(failWrite.promise, "fail the pending Claude settings write", STEP_WAIT_MS)
      throw new Error("settings write failure")
    })
    const built = installSnapshot(paths).catch((error: unknown) => error)
    try {
      await within(settingsWrite.promise, "the first install entering the Claude settings write")
      const before = await deployLeftovers(paths)
      const pointer = await readFile(pointerPath(paths), "utf8")
      const second = join(
        paths.snapshotHome,
        await commitRevision(paths.repository, SECOND_REVISION),
      )
      const attempts = await competingUpdates(paths)
      const whilePending = await deployLeftovers(paths)
      const pointerWhilePending = await unlessMissing(readFile(pointerPath(paths), "utf8"))
      failWrite.resolve()
      expect(await built).toMatchObject({ message: "settings write failure" })
      for (const attempt of attempts) {
        expect(attempt.code).not.toBe(0)
        expect(attempt.output).toContain("another makina install or uninstall")
      }
      expect(whilePending).toEqual(before)
      expect(pointerWhilePending).toBe(pointer)
      expect(await deployLeftovers(paths)).toEqual([])
      expect(await installSnapshot(paths, { host: "opencode" })).toBe(second)
      expect(await readFile(pointerPath(paths), "utf8")).toBe(`${pathToFileURL(second).href}\n`)
      expect(await pathPresent(second)).toBe(true)
    } finally {
      failWrite.resolve()
      await built
      spy.mockRestore()
    }
  },
  STEP_WAIT_MS,
)

test.each([
  ["snapshot install", installSnapshot],
  ["live install", pointEntriesLive],
] as const)(
  "%s keeps later OpenCode entry and pointer edits after a failed Claude settings write",
  async (_mode, install) => {
    const paths = await checkout(fixture)
    await installSnapshot(paths, { host: "opencode" })
    await commitRevision(paths.repository, SECOND_REVISION)
    const changedEntry = join(paths.entryDir, ENTRY_MODULES[0])
    const unchangedEntry = join(paths.entryDir, ENTRY_MODULES[1])
    const before = "// the older OpenCode entry\n"
    await writeFile(changedEntry, before)
    await writeFile(unchangedEntry, before)
    const files = await import("@makina/core/fsPath.ts")
    const edited = "// a newer OpenCode entry\n"
    const pointer = "// a newer pointer\n"
    const spy = spyOn(files, "writeFileKeepingMode").mockImplementationOnce(async () => {
      await writeFile(changedEntry, edited)
      await writeFile(pointerPath(paths), pointer)
      throw new Error("settings write failure")
    })
    try {
      await expect(install(paths)).rejects.toThrow("settings write failure")
      expect(await readFile(changedEntry, "utf8")).toBe(edited)
      expect(await readFile(pointerPath(paths), "utf8")).toBe(pointer)
      expect(await readFile(unchangedEntry, "utf8")).toBe(before)
    } finally {
      spy.mockRestore()
    }
  },
)

test("an edit made while preparing an OpenCode pointer replacement is kept and refuses the install", async () => {
  const paths = await checkout(fixture)
  const pointer = pointerPath(paths)
  const files = await import("@makina/core/fsPath.ts")
  const write = files.writeFileAtomic
  const edited = "// a new OpenCode pointer\n"
  const spy = spyOn(files, "writeFileAtomic").mockImplementation(async (path, ...args) => {
    if (path === pointer) {
      await writeFile(path, edited)
    }
    await write(path, ...args)
  })
  try {
    await expect(installSnapshot(paths, { host: "opencode" })).rejects.toThrow(
      `OpenCode file ${pointer} changed during the update`,
    )
    expect(await readFile(pointer, "utf8")).toBe(edited)
    expect(await pathPresent(paths.entryDir)).toBe(false)
  } finally {
    spy.mockRestore()
  }
})

test("retargeting the OpenCode entry directory while the install locks are being acquired refuses the install", async () => {
  const paths = await checkout(fixture)
  const alias = `${paths.entryDir}-alias`
  const replacement = `${paths.entryDir}-new`
  const newTarget = `${paths.entryDir}-other`
  const linked = { ...paths, entryDir: alias }
  await symlink(paths.entryDir, alias)
  const guards = await import("@makina/core/lockGuard.ts")
  const under = guards.underGuard
  const spy = spyOn(guards, "underGuard").mockImplementationOnce(async (...args) => {
    await symlink(newTarget, replacement)
    await rename(replacement, alias)
    return under(...args)
  })
  try {
    await expect(installSnapshot(linked, { host: "opencode" })).rejects.toThrow(
      "A makina install path changed during the update",
    )
    expect(await deployLeftovers(paths)).toEqual([])
    expect(await readlink(alias)).toBe(newTarget)
    expect(await pathPresent(newTarget)).toBe(false)
  } finally {
    spy.mockRestore()
  }
})

test("snapshot cleanup errors preserve the original install failure after rolling back the entries", async () => {
  const paths = await checkout(fixture)
  const snapshot = join(paths.snapshotHome, await commitRevision(paths.repository, SECOND_REVISION))
  const files = await import("@makina/core/fsPath.ts")
  const fs = await import("node:fs/promises")
  const remove = fs.rm
  const writeFailure = new Error("settings write failure")
  const cleanupFailure = new Error("snapshot cleanup failure")
  const writeSpy = spyOn(files, "writeFileKeepingMode").mockRejectedValueOnce(writeFailure)
  const cleanupSpy = spyOn(fs, "rm").mockImplementation(async (file, ...args) => {
    if (file === snapshot) {
      throw cleanupFailure
    }
    await remove(file, ...args)
  })
  try {
    const failure = await rejectionOf(installSnapshot(paths), "installation")
    expect(failure).toMatchObject({
      cause: writeFailure,
      errors: [writeFailure, { errors: [cleanupFailure] }],
    })
    expect(await pathPresent(snapshot)).toBe(true)
    expect(await pathPresent(pointerPath(paths))).toBe(false)
    expect(await pathPresent(join(paths.entryDir, ENTRY_MODULES[0]))).toBe(false)
  } finally {
    cleanupSpy.mockRestore()
    writeSpy.mockRestore()
  }
})
