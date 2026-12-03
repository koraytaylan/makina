/** The workspace's `install` script: the developer deploy by name, and nothing at all as a dependency install's step. */
import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { DEPENDENCY_INSTALL_NOTE, startedByDependencyInstall } from "@makina/cli/deploy.ts"
import {
  HOME_KEY,
  MAKINA_CLAUDE_SETTINGS_KEY,
  MAKINA_PLUGIN_ENTRY_DIR_KEY,
  MAKINA_SNAPSHOT_HOME_KEY,
  NPM_COMMAND_KEY,
  NPM_LIFECYCLE_EVENT_KEY,
  PATH_KEY,
} from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"

const scratch = scratchDirectories("makina-install-script-")
const ROOT = resolve(import.meta.dir, "..")
/** Where the test tells a deploy to write, inside its fixture home: the snapshots, the plugin entries and the settings. */
const DEPLOY_LOCATIONS = ["snapshots", "entries", "settings.json"]
/** Longest the script may take to start, look at its environment and end. */
const SCRIPT_TEST_MS = 30_000

/** An environment as the entries given, the way a child process receives one. */
function environmentOf(entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries)
}

test("the workspace names its developer deploy `install`, and no script is named `deploy`", async () => {
  const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>
  }
  expect(manifest.scripts.install).toBe("bun scripts/plugin-snapshot.ts refresh")
  expect(Object.keys(manifest.scripts)).not.toContain("deploy")
})

test("only the lifecycle step of a dependency install is told apart from a run by name", () => {
  const lifecycle = environmentOf([[NPM_LIFECYCLE_EVENT_KEY, "install"]])
  expect(startedByDependencyInstall(lifecycle)).toBe(true)
  // npm names its own command there; only a script run by name is `run-script`.
  expect(startedByDependencyInstall({ ...lifecycle, [NPM_COMMAND_KEY]: "install" })).toBe(true)
  expect(startedByDependencyInstall({ ...lifecycle, [NPM_COMMAND_KEY]: "run-script" })).toBe(false)
  expect(startedByDependencyInstall(environmentOf([[NPM_LIFECYCLE_EVENT_KEY, "test"]]))).toBe(false)
  expect(startedByDependencyInstall({})).toBe(false)
})

test(
  "started as a dependency install's step, the script says so in one line and writes no snapshot, entry or setting",
  async () => {
    const home = await scratch()
    const host = hostEnvironment()
    const child = Bun.spawn([process.execPath, "scripts/plugin-snapshot.ts", "refresh"], {
      cwd: ROOT,
      // Every location a deploy writes is inside the fixture, so a guard that failed would still reach no host.
      env: environmentOf([
        [PATH_KEY, host[PATH_KEY] ?? ""],
        [HOME_KEY, home],
        [NPM_LIFECYCLE_EVENT_KEY, "install"],
        [MAKINA_SNAPSHOT_HOME_KEY, join(home, "snapshots")],
        [MAKINA_PLUGIN_ENTRY_DIR_KEY, join(home, "entries")],
        [MAKINA_CLAUDE_SETTINGS_KEY, join(home, "settings.json")],
      ]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ stdout, stderr, code }).toEqual({
      stdout: `${DEPENDENCY_INSTALL_NOTE}\n`,
      stderr: "",
      code: 0,
    })
    // The runtime may keep a cache of its own under the home it was given; the deploy's three locations stay absent.
    const written = await readdir(home)
    expect(written.filter((name) => DEPLOY_LOCATIONS.includes(name))).toEqual([])
  },
  SCRIPT_TEST_MS,
)
