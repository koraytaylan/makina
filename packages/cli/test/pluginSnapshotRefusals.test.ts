/** The Claude Code settings files a deploy refuses before it changes anything, and what it leaves untouched then. */
import { describe, expect, test } from "bun:test"
import { chmod, link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import {
  OWNER_ALL,
  RUNS_AS_ROOT,
  SHARED_FILE_MODE,
  scratchDirectories,
  UNDELETABLE_ENTRIES,
} from "@makina/core/test/execution.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { installSnapshot, pointEntriesLive } from "../src/snapshotInstall.ts"
import { ENTRY_MODULES } from "../src/snapshotRuntime.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  SECOND_REVISION,
  WORKSPACE_PACKAGE,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

/** A file mode that lets its owner read but not write it. */
const READ_ONLY_FILE_MODE = 0o444

const fixture = scratchDirectories("makina-plugin-snapshot-refusals-")

test("a hard-linked settings file is refused before anything changes", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const other = join(paths.claudeSettings, "..", "settings.backup.json")
  await link(paths.claudeSettings, other)
  await expect(installSnapshot(paths)).rejects.toThrow("has other hard links")
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
  expect((await stat(other)).ino).toBe((await stat(paths.claudeSettings)).ino)
})

// Root bypasses permission bits, so the refusals that rely on them cannot happen as root.
describe.skipIf(RUNS_AS_ROOT)("permission refusals", () => {
  test("a read-only or unwritably placed settings file is refused before anything changes", async () => {
    const paths = await checkout(fixture)
    await writeSettings(paths, {})
    const original = await readFile(paths.claudeSettings, "utf8")
    const unchanged = async (): Promise<void> => {
      expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
      expect(await deployLeftovers(paths)).toEqual([])
    }
    await chmod(paths.claudeSettings, READ_ONLY_FILE_MODE)
    try {
      await expect(installSnapshot(paths)).rejects.toThrow("cannot be written")
      await unchanged()
    } finally {
      await chmod(paths.claudeSettings, SHARED_FILE_MODE)
    }
    const directory = join(paths.claudeSettings, "..")
    await chmod(directory, UNDELETABLE_ENTRIES)
    try {
      await expect(installSnapshot(paths)).rejects.toThrow("cannot be written")
      await unchanged()
    } finally {
      await chmod(directory, OWNER_ALL)
    }
  })

  test("a settings file whose missing directory cannot be made is refused before anything changes", async () => {
    const paths = await checkout(fixture)
    const locked = join(paths.repository, "..", "locked-config")
    await mkdir(locked)
    await chmod(locked, UNDELETABLE_ENTRIES)
    try {
      const nested = { ...paths, claudeSettings: join(locked, "claude", "settings.json") }
      await expect(installSnapshot(nested)).rejects.toThrow("cannot be written")
      expect(await deployLeftovers(paths)).toEqual([])
    } finally {
      await chmod(locked, OWNER_ALL)
    }
  })
})

test("a settings file Makina cannot read safely is refused unchanged, and the plugin entries stay as they were", async () => {
  const paths = await checkout(fixture)
  await mkdir(join(paths.claudeSettings, ".."), { recursive: true })
  const refusals: [string, string][] = [
    ["not json", "is not a JSON object"],
    ['{"env": "x"}', "has an env that is not an object"],
    ['{"env": null}', "has an env that is not an object"],
    [`{"env": {"${CLAUDE_CODE_PLUGIN_DIRS_KEY}": ["/a", "/b"]}}`, "that is not a string"],
    [`{"env": {"${CLAUDE_CODE_PLUGIN_DIRS_KEY}": null}}`, "that is not a string"],
  ]
  await forEachSequentially(refusals, async ([text, refusal]) => {
    await writeFile(paths.claudeSettings, text)
    await expect(installSnapshot(paths)).rejects.toThrow(refusal)
    await expect(pointEntriesLive(paths)).rejects.toThrow(refusal)
    expect(await readFile(paths.claudeSettings, "utf8")).toBe(text)
    expect(await deployLeftovers(paths)).toEqual([])
  })
})

test("a plugin folder the list would split, or a checkout entry Claude Code would trim, is refused before anything changes", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const split = { ...paths, snapshotHome: `${paths.snapshotHome}${delimiter}b` }
  await expect(installSnapshot(split)).rejects.toThrow("which separates")
  expect(await deployLeftovers(split)).toEqual([])
  const checkouts: [string, string][] = [
    [`${paths.repository}${delimiter}b`, "which separates"],
    [`${paths.repository} `, "begins or ends with whitespace"],
  ]
  await forEachSequentially(checkouts, async ([repository, refusal]) => {
    await expect(pointEntriesLive({ ...paths, repository })).rejects.toThrow(refusal)
  })
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
})

test("a checkout with no installed dependencies, or no link for a workspace package, is refused before anything changes", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const modules = join(paths.repository, NODE_MODULES)
  await rm(join(modules, WORKSPACE_PACKAGE))
  await expect(installSnapshot(paths)).rejects.toThrow(
    `refused: ${modules} holds no link for the workspace package ${WORKSPACE_PACKAGE}, so a snapshot of ${paths.repository} would not load; run bun install in ${paths.repository}, then try again`,
  )
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
  await rm(modules, { recursive: true })
  await expect(installSnapshot(paths)).rejects.toThrow(
    `refused: ${paths.repository} has no ${NODE_MODULES} directory, so a snapshot of it would not load; run bun install in ${paths.repository}, then try again`,
  )
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
})

test("claudeSettingsFor throwing after snapshot build cleans up the newly built unused snapshot", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const validated = {
    ...paths,
    validatePlugin: async () => {
      await writeFile(paths.claudeSettings, "not json")
      return []
    },
  }
  await expect(installSnapshot(validated, { host: "all" })).rejects.toThrow("is not a JSON object")
  expect(await deployLeftovers(paths)).toEqual([])
})

describe.skipIf(RUNS_AS_ROOT)("host all rollback", () => {
  test("a Claude settings write failure on host all restores OpenCode's pointer and removes the new snapshot", async () => {
    const paths = await checkout(fixture)
    const first = await installSnapshot(paths, { host: "opencode" })
    const prevPointer = await readFile(pointerPath(paths), "utf8")
    await writeSettings(paths, {})
    const directory = join(paths.claudeSettings, "..")
    let locked = false
    const validated = {
      ...paths,
      validatePlugin: async () => {
        if (!locked) {
          locked = true
          await chmod(directory, UNDELETABLE_ENTRIES)
        }
        return []
      },
    }
    try {
      await commitRevision(paths.repository, SECOND_REVISION)
      await expect(installSnapshot(validated, { host: "all" })).rejects.toThrow("cannot be written")
      expect(await readFile(pointerPath(paths), "utf8")).toBe(prevPointer)
      expect(await pathPresent(first)).toBe(true)
    } finally {
      await chmod(directory, OWNER_ALL)
    }
  })

  test("an OpenCode pointer write failure restores OpenCode's pointer and removes the new snapshot without creating Claude settings", async () => {
    const paths = await checkout(fixture)
    const first = await installSnapshot(paths, { host: "opencode" })
    const prevPointer = await readFile(pointerPath(paths), "utf8")
    const beforeSnapshots = await readdir(paths.snapshotHome)
    const claudeDir = join(paths.claudeSettings, "..")
    await commitRevision(paths.repository, SECOND_REVISION)
    await writeFile(join(paths.entryDir, "tui.ts"), "// stale\n")
    await chmod(paths.entryDir, UNDELETABLE_ENTRIES)
    try {
      await expect(installSnapshot(paths, { host: "opencode" })).rejects.toThrow()
      expect(await readFile(pointerPath(paths), "utf8")).toBe(prevPointer)
      expect(await pathPresent(first)).toBe(true)
      expect(await readdir(paths.snapshotHome)).toEqual(beforeSnapshots)
      expect(await pathPresent(claudeDir)).toBe(false)
    } finally {
      await chmod(paths.entryDir, OWNER_ALL)
    }
  })
})

test("an unreadable OpenCode entry leaves no newly built snapshot or pointer", async () => {
  const paths = await checkout(fixture)
  await mkdir(join(paths.entryDir, ENTRY_MODULES[0]), { recursive: true })
  await expect(installSnapshot(paths, { host: "opencode" })).rejects.toMatchObject({
    code: "EISDIR",
  })
  expect(await deployLeftovers(paths)).toEqual([`entries/${ENTRY_MODULES[0]}`])
})

test("a Claude pointer failure restores raw settings without replacing unchanged OpenCode entries", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths, { host: "opencode" })
  const identities = () =>
    Promise.all(
      ENTRY_MODULES.map(async (name) => {
        const { ino, mtimeNs } = await stat(join(paths.entryDir, name), { bigint: true })
        return { ino, mtimeNs }
      }),
    )
  const before = await identities()
  const prevPointer = await readFile(pointerPath(paths), "utf8")
  const originalSettings = `{\n  "env": {\n    "KEEP_ME": "yes"\n  }\n}\n`
  await mkdir(join(paths.claudeSettings, ".."), { recursive: true })
  await writeFile(paths.claudeSettings, originalSettings)
  await commitRevision(paths.repository, SECOND_REVISION)
  const blockingPointer = join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT)
  await mkdir(blockingPointer, { recursive: true })
  await expect(installSnapshot(paths, { host: "all" })).rejects.toThrow()
  expect(await readFile(pointerPath(paths), "utf8")).toBe(prevPointer)
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(originalSettings)
  expect(await pathPresent(first)).toBe(true)
  expect(await identities()).toEqual(before)
})

test("pointEntriesLive restores OpenCode entries and pointer when Claude settings write fails", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths, { host: "opencode" })
  const prevPointer = await readFile(pointerPath(paths), "utf8")
  const prevIndex = await readFile(join(paths.entryDir, "index.ts"), "utf8")
  const blockingPointer = join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT)
  await mkdir(blockingPointer, { recursive: true })
  await expect(pointEntriesLive(paths)).rejects.toThrow()
  expect(await readFile(pointerPath(paths), "utf8")).toBe(prevPointer)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toBe(prevIndex)
})
