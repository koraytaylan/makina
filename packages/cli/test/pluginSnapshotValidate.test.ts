/** The deploy's load check: Claude Code's validator reads each served plugin folder, and an error refuses the deploy. */
import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { buildDirectory, shellQuote } from "@makina/core/execution.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { runShell } from "@makina/core/runShell.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { programStub } from "@makina/core/test/programStub.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { GUARD_PLUGIN_FOLDER } from "../src/claudeSettings.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { checkoutSource } from "../src/snapshotSource.ts"
import { COMPLETE_MARKER, pruneSnapshots } from "../src/snapshotStore.ts"
import {
  claudePluginErrors,
  reportErrors,
  requireLoadablePlugins,
} from "../src/snapshotValidate.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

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
  await requireLoadablePlugins("/snapshot", (dir) => {
    checked.push(dir)
    return Promise.resolve([])
  })
  expect(checked).toEqual(["/snapshot", join("/snapshot", GUARD_PLUGIN_FOLDER)])
  const guard = join("/snapshot", GUARD_PLUGIN_FOLDER)
  await expect(
    requireLoadablePlugins("/snapshot", (dir) =>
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

test("a redeploy refused for an earlier snapshot it reused keeps that snapshot for the sessions that load it", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const first = await installSnapshot(paths)
  const firstCommit = basename(first)
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  const deployed = await readFile(paths.claudeSettings, "utf8")
  const refused = {
    ...paths,
    validatePlugin: () => Promise.resolve(["hooks: refused"]),
  }
  const earlier = { ...checkoutSource(paths.repository), name: () => Promise.resolve(firstCommit) }
  await expect(installSnapshot(refused, { source: earlier })).rejects.toThrow(
    "nothing was deployed",
  )
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(deployed)
  expect(await pathPresent(join(first, COMPLETE_MARKER))).toBe(true)
})

test("a validator that fails after printing a clean report leaves the installation untouched", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  const original = await readFile(paths.claudeSettings, "utf8")
  const report = JSON.stringify({ manifest: { errors: [] }, contents: [] })
  const bin = await programStub("claude", `printf '%s' '${report}'\necho interrupted >&2\nexit 124`)
  const validatePlugin = (dir: string) =>
    claudePluginErrors(dir, (program) => Promise.resolve(join(bin, program)))
  await expect(installSnapshot({ ...paths, validatePlugin })).rejects.toThrow(
    "claude plugin validate exited with status 124: interrupted",
  )
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(original)
  expect(await deployLeftovers(paths)).toEqual([])
})

test("unreadable validator report keeps the unreadable prefix and includes exit status and stderr", async () => {
  const folder = await fixture()
  const bin = await programStub("claude", "echo validator exploded >&2\nexit 7")
  const errors = await claudePluginErrors(folder, (program) => Promise.resolve(join(bin, program)))
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("claude plugin validate did not write a readable report")
  expect(errors[0]).toContain("exit 7")
  expect(errors[0]).toContain("validator exploded")
})

const CONCURRENT_PROBE_MS = 25

test("requireLoadablePlugins validates both served folders concurrently", async () => {
  const started: string[] = []
  let active = 0
  let peak = 0
  await requireLoadablePlugins("/snapshot", async (dir) => {
    started.push(dir)
    active += 1
    peak = Math.max(peak, active)
    await new Promise((done) => setTimeout(done, CONCURRENT_PROBE_MS))
    active -= 1
    return []
  })
  expect(started).toEqual(["/snapshot", join("/snapshot", GUARD_PLUGIN_FOLDER)])
  expect(peak).toBe(2)
})

/** How long the test waits for the fake validator to have written its report: 100 looks 50 ms apart. */
const REPORT_WRITTEN_POLL = { attempts: 100, intervalMs: 50 }

test("a prune of the snapshot home while Claude Code's validator runs never takes its report", async () => {
  const paths = await checkout(fixture)
  await mkdir(paths.snapshotHome, { recursive: true })
  const signals = await fixture()
  const written = join(signals, "written")
  const resume = join(signals, "resume")
  expect((await runShell(signals, `mkfifo ${shellQuote(resume)}`)).code).toBe(0)
  const report = JSON.stringify({ manifest: { errors: [] }, contents: [] })
  // The fake validator writes its report, says so, and waits until the prune ran before it ends.
  const bin = await programStub(
    "claude",
    `printf '%s' '${report}'\n: > ${shellQuote(written)}\nread _ < ${shellQuote(resume)}`,
  )
  const errors = claudePluginErrors(paths.repository, (program) =>
    Promise.resolve(join(bin, program)),
  )
  expect(await pollUntil(() => pathPresent(written), REPORT_WRITTEN_POLL)).toBe(true)
  await pruneSnapshots(paths, [])
  await writeFile(resume, "\n")
  expect(await within(errors, "the validation")).toEqual([])
})

test("the validation leaves no build directory of the plugin folder behind, whatever the validator reports", async () => {
  const folder = await fixture()
  const reports = [
    JSON.stringify({ manifest: { errors: [] }, contents: [] }),
    JSON.stringify({ manifest: { errors: [{ path: "name", message: "missing" }] }, contents: [] }),
    "not a report",
  ]
  await forEachSequentially(reports, async (report) => {
    const bin = await programStub("claude", `printf '%s' '${report}'`)
    await claudePluginErrors(folder, (program) => Promise.resolve(join(bin, program)))
    expect(await pathPresent(buildDirectory(folder))).toBe(false)
  })
})

describe.skipIf(!CLAUDE_RUNS)("with Claude Code installed", () => {
  test(
    "Claude Code's own validator loads this checkout's makina and guard plugins with no error",
    async () => {
      expect(await claudePluginErrors(PLUGIN_ROOT)).toEqual([])
      expect(await claudePluginErrors(join(PLUGIN_ROOT, GUARD_PLUGIN_FOLDER))).toEqual([])
    },
    REAL_VALIDATE_TIMEOUT_MS,
  )
})
