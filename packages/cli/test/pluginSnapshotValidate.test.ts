/** The deploy's load check: Claude Code's validator reads each served plugin folder, and an error refuses the deploy. */
import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { runShell } from "@makina/core/runShell.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { GUARD_PLUGIN_FOLDER } from "../src/claudeSettings.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import {
  claudePluginErrors,
  reportErrors,
  requireLoadablePlugins,
} from "../src/snapshotValidate.ts"
import { checkout, deployLeftovers, writeSettings } from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-plugin-snapshot-validate-")

/** This checkout, which holds the makina plugin and its guard plugin. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..", "..")

/** The longest the real validator may take on both folders. */
const REAL_VALIDATE_TIMEOUT_MS = 240_000
/** The longest `claude --version` may take to say whether Claude Code runs here. */
const CLAUDE_PROBE_TIMEOUT_MS = 30_000

/**
 * Whether a real Claude Code runs here, found where the validator's command finds it. The test preload puts a stub
 * that refuses to run in its place, so a machine without Claude Code finds only the stub and cannot run the one test
 * of Claude Code's own validator.
 */
const CLAUDE_RUNS =
  (await runShell(PLUGIN_ROOT, "claude --version", undefined, CLAUDE_PROBE_TIMEOUT_MS)).code === 0

/** The error the loader gave the hooks module that failed to load, as the report carries it. */
const LOAD_ERROR = {
  path: "modules.../packages/claude/src/register.ts",
  message: 'packages/claude/src/modPane.ts, compiled line 177: $ is passed to "planAction"',
  code: null,
}

test("a report's manifest and content errors are its load errors; submission findings and warnings are not", () => {
  const report = {
    success: false,
    manifest: { errors: [{ path: "name", message: "missing" }], warnings: [{ path: "version" }] },
    contents: [{ errors: [LOAD_ERROR], warnings: [] }, { errors: [] }],
    directory: { findings: [{ code: "LICENSE_MISSING", severity: "error", blocking: true }] },
    digestRefusal: "node_modules is not a regular file",
  }
  expect(reportErrors(JSON.stringify(report))).toEqual([
    "name: missing",
    `${LOAD_ERROR.path}: ${LOAD_ERROR.message}`,
  ])
  expect(reportErrors(JSON.stringify({ manifest: { errors: [] }, contents: [] }))).toEqual([])
})

test("a report that cannot be read is an error, never a pass", () => {
  const unreadable = "claude plugin validate did not write a readable report"
  for (const text of [
    "",
    "not json",
    "[]",
    JSON.stringify({ manifest: { errors: [] } }),
    JSON.stringify({ manifest: {}, contents: [] }),
    JSON.stringify({ manifest: { errors: [] }, contents: [{ errors: ["text"] }] }),
  ]) {
    expect(reportErrors(text)).toEqual([unreadable])
  }
})

test("both served folders are checked, and an error in either refuses naming it and its errors", async () => {
  const checked: string[] = []
  await requireLoadablePlugins("/snapshot", "/scratch", (dir) => {
    checked.push(dir)
    return Promise.resolve([])
  })
  expect(checked).toEqual(["/snapshot", join("/snapshot", GUARD_PLUGIN_FOLDER)])
  const guard = join("/snapshot", GUARD_PLUGIN_FOLDER)
  await expect(
    requireLoadablePlugins("/snapshot", "/scratch", (dir) =>
      Promise.resolve(["hooks: refused", "other: refused"].filter(() => dir === guard)),
    ),
  ).rejects.toThrow(
    `refused: Claude Code would not load ${guard}, so nothing was deployed: hooks: refused; other: refused`,
  )
})

test("a deploy whose snapshot would not load changes no setting or entry and removes the new snapshot", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const refused = { ...paths, validatePlugin: () => Promise.resolve(["hooks: refused"]) }
  await expect(installSnapshot(refused)).rejects.toThrow("so nothing was deployed: hooks: refused")
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
})

test("a redeploy refused for a snapshot the settings already name keeps that snapshot and the settings", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const snapshot = await installSnapshot(paths)
  const deployed = await readFile(paths.claudeSettings, "utf8")
  const refused = { ...paths, validatePlugin: () => Promise.resolve(["hooks: refused"]) }
  await expect(installSnapshot(refused)).rejects.toThrow("nothing was deployed")
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(deployed)
  expect(await deployLeftovers(paths)).toContain(`snapshots/${snapshot.split("/").at(-1)}`)
})

describe.skipIf(!CLAUDE_RUNS)("with Claude Code installed", () => {
  test(
    "Claude Code's own validator loads this checkout's makina and guard plugins with no error",
    async () => {
      const scratch = await fixture()
      expect(await claudePluginErrors(PLUGIN_ROOT, scratch)).toEqual([])
      expect(await claudePluginErrors(join(PLUGIN_ROOT, GUARD_PLUGIN_FOLDER), scratch)).toEqual([])
    },
    REAL_VALIDATE_TIMEOUT_MS,
  )
})
