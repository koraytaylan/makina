import { expect, test } from "bun:test"
import { copyFile, cp, readFile, readlink, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { INSTALL_SCRIPT } from "@makina/cli/releaseSource.ts"
import { COMPLETE_MARKER } from "@makina/cli/snapshotStore.ts"
import { RELEASE_VERSION, unpackedRelease, writeFiles } from "@makina/cli/test/releaseFixtures.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { PATH_KEY } from "@makina/core/externalKeys.ts"
import { lstatIfPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { initTestRepository, sh } from "@makina/core/test/execution.ts"
import { buildReleaseAssets } from "../scripts/releaseAssets.ts"
import { fixture, machine, SCRIPT, SCRIPT_TEST_MS } from "./installShHarness.ts"

/** Pack the real command line with only workspace dependencies, so the whole update runs offline. */
async function launcherFixture() {
  const { repository } = await unpackedRelease(fixture)
  await copyFile(SCRIPT, join(repository, INSTALL_SCRIPT))
  await forEachSequentially(["cli", "core"], async (name) => {
    const source = resolve(import.meta.dir, "../packages", name)
    const target = join(repository, "packages", name)
    await cp(join(source, "src"), join(target, "src"), { recursive: true })
  })
  await writeFiles(repository, {
    "package.json": await readFile(join(repository, "makina-workspace.json"), "utf8"),
    "packages/claude/package.json": JSON.stringify({ name: "@makina/claude" }),
    "packages/claude-guard/package.json": JSON.stringify({ name: "@makina/claude-guard" }),
    "packages/core/package.json": JSON.stringify({
      name: "@makina/core",
      exports: { "./*": "./src/*" },
    }),
    "packages/cli/package.json": JSON.stringify({
      name: "@makina/cli",
      version: RELEASE_VERSION,
      engines: { bun: ">=1.4.5" },
      dependencies: { "@makina/core": "workspace:*" },
    }),
    ".gitignore": "bun.lock\nnode_modules/\n",
  })
  const mirror = await fixture()
  const { home, env } = await machine(mirror)
  const bin = join(home, ".local/bin")
  const command = join(bin, "makina")
  const environment = Object.entries(env)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(" ")
  const run = (words: string) => sh(home, `env -i ${environment} ${words}`)
  await initTestRepository(repository)
  await commitAll(repository, "chore: fixture")
  const lock = await sh(repository, "bun install --lockfile-only")
  if (lock.code !== 0) {
    throw new Error(lock.output)
  }
  await initTestRepository(mirror)
  const publish = async (build: string) => {
    const tag = `v${RELEASE_VERSION}-dev.${build}`
    await buildReleaseAssets(repository, join(mirror, "releases/download", tag), {
      kind: "develop",
      build,
    })
    await commitAll(mirror, "chore: publish")
    await gitOk(mirror, ["tag", tag])
  }
  await publish("1")
  const install = () => run(`MAKINA_VERSION=develop sh ${shellQuote(SCRIPT)} install opencode`)
  const local = (words: string) =>
    run(`PATH=${shellQuote(`${bin}:${env[PATH_KEY]}`)} makina ${words}`)
  return { command, home, install, local, publish }
}

test(
  "a script install leaves a working offline launcher, follows develop on update and removes the launcher at uninstall",
  async () => {
    const { command, install, local, publish, home } = await launcherFixture()
    const installed = await install()
    expect(installed.code, installed.output).toBe(0)
    expect(installed.output).toContain(command)
    expect(installed.output).toContain('export PATH="$HOME/.local/bin:$PATH"')
    const previous = await readlink(command)
    await writeFile(join(home, ".env"), "MAKINA_SNAPSHOT_HOME=/wrong\n")
    await writeFile(join(home, "bunfig.toml"), 'preload = ["missing"]\n')
    const version = await local("version")
    expect(version.code, version.output).toBe(0)
    expect(version.output).toContain(`OpenCode: ${RELEASE_VERSION}-dev.1`)
    expect(version.output).not.toContain("downloading")
    const doctor = await local("doctor")
    expect(doctor.output).toContain(`${RELEASE_VERSION}-dev.1`)
    expect(doctor.output).toContain("Platform:")
    expect(doctor.output).not.toContain("downloading")
    const marker = join(dirname(previous), COMPLETE_MARKER)
    const original = await readFile(marker)
    await writeFile(marker, "damaged")
    const damaged = await local("version")
    expect(damaged.code).not.toBe(0)
    expect(damaged.output).toContain("run install.sh")
    expect(await readFile(marker, "utf8")).toBe("damaged")
    await writeFile(marker, original)
    await publish("2")
    const update = await local("update")
    expect(update.code, update.output).toBe(0)
    expect(update.output).toContain("makina: downloading")
    expect(await readlink(command)).not.toBe(previous)
    expect((await local("--version")).output).toContain(`${RELEASE_VERSION}-dev.2`)
    const removed = await local("uninstall opencode")
    expect(removed.code, removed.output).toBe(0)
    expect(removed.output).not.toContain("downloading")
    expect(await lstatIfPresent(command)).toBeUndefined()
  },
  SCRIPT_TEST_MS,
)
