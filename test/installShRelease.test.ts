/**
 * `install.sh` and a release packed from a commit: the script installs the release's dependencies from the lockfile it
 * ships before it starts the release's own launcher, which then runs with Bun's auto-install off.
 */

import { expect, test } from "bun:test"
import { copyFile, mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { INSTALL_SCRIPT } from "@makina/cli/releaseSource.ts"
import { writeFiles } from "@makina/cli/test/releaseFixtures.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { initTestRepository, sh } from "@makina/core/test/execution.ts"
import { buildReleaseAssets, RELEASE_CHECKSUM, RELEASE_TARBALL } from "../scripts/releaseAssets.ts"
import { fixture, install, SCRIPT_TEST_MS, wanting } from "./installShHarness.ts"

/** The dependency the packed fixture's core imports, shipped beside it so its install needs no registry. */
const VENDORED_DEPENDENCY = "packages/core/vendor/greeting"

/**
 * A committed fixture workspace laid out as makina's: the real launcher, a command line that prints what core imports
 * from a dependency, and the lockfile Bun made for it.
 */
async function packableWorkspace(): Promise<string> {
  const checkout = join(await fixture(), "checkout")
  const launcher = await readFile(
    resolve(import.meta.dir, "..", "packages/cli/bin/makina.mjs"),
    "utf8",
  )
  await writeFiles(checkout, {
    "package.json": `${JSON.stringify({ name: "makina-workspace", private: true, workspaces: ["packages/*"] })}\n`,
    "bunfig.toml": '[install]\nlinker = "hoisted"\n',
    "tsconfig.json": `${JSON.stringify({ compilerOptions: {}, include: ["packages"] })}\n`,
    ".gitignore": "bun.lock\nnode_modules/\n",
    [INSTALL_SCRIPT]: "#!/bin/sh\n",
    ".claude-plugin/plugin.json": `${JSON.stringify({ name: "makina" })}\n`,
    "hooks/hooks.json": `${JSON.stringify({ modules: [] })}\n`,
    "packages/cli/package.json": `${JSON.stringify({
      name: "@makina/cli",
      version: "0.4.0",
      engines: { bun: ">=1.4.5" },
      bin: { makina: "./bin/makina.mjs" },
      dependencies: { "@makina/core": "workspace:*" },
    })}\n`,
    "packages/cli/bin/makina.mjs": launcher,
    "packages/cli/src/main.ts":
      'import { greeting } from "@makina/core/x.ts"\nconsole.log([greeting, ...process.argv.slice(2)].join(": "))\n',
    "packages/core/package.json": `${JSON.stringify({
      name: "@makina/core",
      exports: { "./*": "./src/*" },
      dependencies: { greeting: "file:./vendor/greeting" },
    })}\n`,
    "packages/core/src/x.ts": 'export { greeting } from "greeting"\n',
    [join(VENDORED_DEPENDENCY, "package.json")]:
      `${JSON.stringify({ name: "greeting", version: "1.0.0", type: "module", main: "index.js" })}\n`,
    [join(VENDORED_DEPENDENCY, "index.js")]:
      'export const greeting = "installed from the lockfile"\n',
  })
  await initTestRepository(checkout)
  const cache = await fixture()
  const installed = await sh(
    checkout,
    `BUN_INSTALL_CACHE_DIR="${cache}" "${process.execPath}" install`,
  )
  if (installed.code !== 0) {
    throw new Error(`could not install the fixture workspace: ${installed.output}`)
  }
  // Committed after the install, which marks the launcher executable as it links it.
  await commitAll(checkout, "chore: workspace")
  return checkout
}

test(
  "the packed release's own command line runs on the dependencies its lockfile installs, with Bun's auto-install off",
  async () => {
    const checkout = await packableWorkspace()
    const assets = await fixture()
    await rm(assets, { recursive: true })
    const { tag } = await buildReleaseAssets(checkout, assets, { kind: "develop", build: "1" })
    const mirror = await fixture()
    const published = join(mirror, "releases", "download", tag)
    await mkdir(published, { recursive: true })
    await forEachSequentially([RELEASE_TARBALL, RELEASE_CHECKSUM], (name) =>
      copyFile(join(assets, name), join(published, name)),
    )
    const run = await install(mirror, { variables: wanting(tag), words: ["version"] })
    expect(run.stderr).toBe("")
    expect(run.stdout).toContain("installed from the lockfile: version")
    expect({ code: run.code, left: run.left }).toEqual({ code: 0, left: [] })
  },
  SCRIPT_TEST_MS,
)
