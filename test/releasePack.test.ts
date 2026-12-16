/**
 * The release package: packed from a commit of a fixture workspace, it ships the served sources and no tests, and an
 * install from it serves each host choice from a snapshot of its own; a pack that would not be a commit is refused.
 * The assets of a GitHub release are that package as a tarball with its checksum and the commit's install script.
 */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { INSTALL_SCRIPT, releaseSource } from "@makina/cli/releaseSource.ts"
import { installSnapshot } from "@makina/cli/snapshotInstall.ts"
import { pluginDirs, pluginEntries } from "@makina/cli/test/pluginSnapshotFixtures.ts"
import { recordingInstaller, writeFiles } from "@makina/cli/test/releaseFixtures.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { pathPresent, unlessMissing } from "@makina/core/fsPath.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { initTestRepository, scratchDirectories, sh } from "@makina/core/test/execution.ts"
import {
  buildReleaseAssets,
  RELEASE_CHECKSUM,
  RELEASE_TAG,
  RELEASE_TARBALL,
  type ReleaseRequest,
} from "../scripts/releaseAssets.ts"
import { packRelease } from "../scripts/releasePack.ts"

const fixture = scratchDirectories("makina-release-pack-")

/** The workspace root manifest of the fixture, which the release ships as `makina-workspace.json`. */
const WORKSPACE_MANIFEST = `${JSON.stringify({ name: "makina-workspace", private: true, workspaces: ["packages/*"] })}\n`

/** The committed files of the fixture workspace: one package of each kind a release reads, tests among them. */
const WORKSPACE_FILES: Readonly<Record<string, string>> = {
  "package.json": WORKSPACE_MANIFEST,
  "bunfig.toml": '[install]\nlinker = "hoisted"\n',
  "tsconfig.json": `${JSON.stringify({ compilerOptions: { jsx: "react-jsx" }, include: ["packages"] })}\n`,
  ".gitignore": "bun.lock\nnode_modules/\n",
  "README.md": "not shipped\n",
  "install.sh": "#!/bin/sh\n",
  "scripts/tool.ts": "// not shipped\n",
  ".claude-plugin/plugin.json": `${JSON.stringify({ name: "makina" })}\n`,
  "hooks/hooks.json": `${JSON.stringify({ modules: [] })}\n`,
  "packages/cli/package.json": `${JSON.stringify({
    name: "@makina/cli",
    version: "0.4.0",
    private: true,
    engines: { bun: ">=1.4.5" },
    bin: { makina: "./bin/makina.mjs" },
    dependencies: { "@makina/core": "workspace:*" },
  })}\n`,
  "packages/cli/bin/makina.mjs": "// launcher\n",
  "packages/cli/src/main.ts": "export {}\n",
  "packages/cli/test/main.test.ts": "// not shipped\n",
  "packages/core/package.json": `${JSON.stringify({ name: "@makina/core", exports: { "./*": "./src/*" } })}\n`,
  "packages/core/src/x.ts": "export const x = 1\n",
  "packages/core/test/fixture.ts": "// not shipped\n",
  "packages/opencode/package.json": `${JSON.stringify({ name: "@makina/opencode" })}\n`,
  "packages/opencode/index.ts": "export default 1\n",
  "packages/opencode/tui.ts": "export default 2\n",
  "packages/claude-guard/.claude-plugin/plugin.json": `${JSON.stringify({ name: "makina-guard" })}\n`,
  "packages/claude/package.json": JSON.stringify({ name: "@makina/claude" }),
  "packages/claude/src/register.ts": "{}",
  "packages/claude/src/server.ts": "{}",
  "packages/claude/src/attach.ts": "{}",
  "packages/claude/src/relay.ts": "{}",
  "packages/claude-guard/hooks/hooks.json": "{}",
  "packages/claude-guard/hooks/guardRegister.ts": "{}",
  "packages/claude-guard/package.json": `${JSON.stringify({ name: "@makina/claude-guard" })}\n`,
}

/** A committed fixture workspace with its (ignored) lockfile, and a release directory beside it that does not exist yet. */
async function workspace(): Promise<{ checkout: string; target: string }> {
  const scratch = await fixture()
  const checkout = join(scratch, "checkout")
  await writeFiles(checkout, WORKSPACE_FILES)
  await initTestRepository(checkout)
  await commitAll(checkout, "chore: workspace")
  await writeFile(join(checkout, "bun.lock"), "{}\n")
  return { checkout, target: join(scratch, "release") }
}

/** Every file under `directory`, relative to it, in code-unit order; none for an absent directory. */
async function filesUnder(directory: string): Promise<string[]> {
  const entries = await unlessMissing(
    readdir(directory, { recursive: true, withFileTypes: true }),
    [],
  )
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort(compareCodeUnits)
}

const PACKED_FILES = [
  ".claude-plugin/plugin.json",
  "bun.lock",
  "bunfig.toml",
  "hooks/hooks.json",
  INSTALL_SCRIPT,
  "makina-workspace.json",
  "package.json",
  "packages/claude-guard/.claude-plugin/plugin.json",
  "packages/claude/package.json",
  "packages/claude/src/register.ts",
  "packages/claude/src/server.ts",
  "packages/claude/src/attach.ts",
  "packages/claude/src/relay.ts",
  "packages/claude-guard/hooks/hooks.json",
  "packages/claude-guard/hooks/guardRegister.ts",
  "packages/claude-guard/package.json",
  "packages/cli/bin/makina.mjs",
  "packages/cli/package.json",
  "packages/cli/src/main.ts",
  "packages/core/package.json",
  "packages/core/src/x.ts",
  "packages/opencode/index.ts",
  "packages/opencode/package.json",
  "packages/opencode/tui.ts",
  "tsconfig.json",
].sort(compareCodeUnits)

test("a release holds the served sources of the commit, the lockfile and its generated manifest, and no test or tool", async () => {
  const { checkout, target } = await workspace()
  const commit = await revParse(checkout, "HEAD")
  expect(await packRelease(checkout, target)).toEqual([
    `Packed makina from commit ${commit} into ${target}.`,
  ])
  expect(await filesUnder(target)).toEqual(PACKED_FILES)
  expect(await readFile(join(target, "makina-workspace.json"), "utf8")).toBe(WORKSPACE_MANIFEST)
  expect(JSON.parse(await readFile(join(target, "package.json"), "utf8"))).toEqual({
    name: "makina",
    version: "0.4.0",
    description: "A software factory for Claude Code and OpenCode.",
    type: "module",
    bin: { makina: "packages/cli/bin/makina.mjs" },
    files: [
      ".claude-plugin",
      "hooks",
      INSTALL_SCRIPT,
      "packages",
      "bunfig.toml",
      "bun.lock",
      "tsconfig.json",
      "makina-workspace.json",
    ],
    engines: { bun: ">=1.4.5", node: ">=18" },
  })
  // The workspace's own settings stay, so the snapshot compiles its JSX modules as a checkout's would.
  expect(JSON.parse(await readFile(join(target, "tsconfig.json"), "utf8"))).toEqual({
    compilerOptions: { jsx: "react-jsx", paths: { "@makina/core/*": ["./packages/core/src/*"] } },
    include: ["packages"],
  })
})

test("an install from a packed release serves each host choice alone, from a snapshot whose dependencies it installed", async () => {
  const { checkout, target } = await workspace()
  await packRelease(checkout, target)
  await forEachSequentially(["claude", "opencode", "all"] as const, async (host) => {
    const scratch = await fixture()
    const paths = {
      repository: target,
      snapshotHome: join(scratch, "snapshot"),
      entryDir: join(scratch, "entries"),
      claudeSettings: join(scratch, "claude", "settings.json"),
      validatePlugin: () => Promise.resolve([]),
    }
    const installer = recordingInstaller()
    const snapshot = await installSnapshot(paths, {
      host,
      source: releaseSource(target, installer.install),
    })
    expect(installer.installs).toHaveLength(1)
    expect(await readFile(join(snapshot, "package.json"), "utf8")).toBe(WORKSPACE_MANIFEST)
    expect(await pathPresent(join(snapshot, "packages", "cli", "test"))).toBe(false)
    expect(await pathPresent(join(snapshot, "tsconfig.json"))).toBe(true)
    const listed = await unlessMissing(pluginDirs(paths.claudeSettings), [])
    expect(listed).toEqual(pluginEntries(snapshot).filter(() => host !== "opencode"))
    const entries = await filesUnder(paths.entryDir)
    expect(entries.length > 0).toBe(host !== "claude")
  })
})

test("a pack that would not be a commit, or that names a place it may not write, is refused and writes nothing", async () => {
  const { checkout, target } = await workspace()
  const parent = join(target, "..")
  const taken = join(parent, "taken")
  await mkdir(taken)
  const before = await readdir(parent)
  const uncommitted: [string, string][] = [
    ["packages/core/src/x.ts", "has uncommitted or untracked files it would serve"],
    ["packages/core/src/new.ts", "packages/core/src/new.ts"],
  ]
  await forEachSequentially(uncommitted, async ([file, refusal]) => {
    await writeFile(join(checkout, file), "changed\n")
    await expect(packRelease(checkout, target)).rejects.toThrow(refusal)
    await commitAll(checkout, "chore: change")
  })
  await expect(packRelease(checkout, join(checkout, "release"))).rejects.toThrow(
    `refused: ${join(checkout, "release")} is not an absolute path outside ${checkout}`,
  )
  await expect(packRelease(checkout, taken)).rejects.toThrow(
    `refused: ${taken} already exists; name a directory that does not exist yet`,
  )
  await rm(join(checkout, "bun.lock"))
  await expect(packRelease(checkout, target)).rejects.toThrow(
    `refused: ${checkout} has no bun.lock; run bun install there, then pack again`,
  )
  expect(await readdir(parent)).toEqual(before)
  expect(await pathPresent(join(checkout, "release"))).toBe(false)
})

/** The version a JSON manifest at `path` declares. */
async function declaredVersion(path: string): Promise<string> {
  return (JSON.parse(await readFile(path, "utf8")) as { version: string }).version
}

test("a development build's assets are the tarball of a numbered pre-release, its checksum, its tag and the commit's install script", async () => {
  const { checkout, target } = await workspace()
  expect(await buildReleaseAssets(checkout, target, { kind: "develop", build: "7" })).toEqual({
    tag: "v0.4.0-dev.7",
    version: "0.4.0-dev.7",
  })
  expect(await filesUnder(target)).toEqual(
    [INSTALL_SCRIPT, RELEASE_TARBALL, RELEASE_CHECKSUM, RELEASE_TAG].sort(compareCodeUnits),
  )
  expect(await readFile(join(target, INSTALL_SCRIPT), "utf8")).toBe("#!/bin/sh\n")
  expect(await readFile(join(target, RELEASE_TAG), "utf8")).toBe("v0.4.0-dev.7\n")
  const tarball = await readFile(join(target, RELEASE_TARBALL))
  expect(await readFile(join(target, RELEASE_CHECKSUM), "utf8")).toBe(`${sha256Hex(tarball)}\n`)
  const unpacked = await fixture()
  expect((await sh(unpacked, `tar -xzf "${join(target, RELEASE_TARBALL)}"`)).code).toBe(0)
  expect(await declaredVersion(join(unpacked, "package.json"))).toBe("0.4.0-dev.7")
  expect(await declaredVersion(join(unpacked, "packages", "cli", "package.json"))).toBe(
    "0.4.0-dev.7",
  )
})

test("a version tag releases the version the commit declares", async () => {
  const { checkout, target } = await workspace()
  expect(await buildReleaseAssets(checkout, target, { kind: "tag", tag: "v0.4.0" })).toEqual({
    tag: "v0.4.0",
    version: "0.4.0",
  })
})

test("assets of a misnamed release, an uncommitted or script-less commit, or over an existing directory are refused and leave nothing", async () => {
  const { checkout, target } = await workspace()
  const refusals: [ReleaseRequest, string][] = [
    [{ kind: "tag", tag: "v0.5.0" }, "refused: the tag v0.5.0 does not name the version 0.4.0"],
    [{ kind: "develop", build: "seven" }, "refused: seven is not a build number"],
  ]
  await forEachSequentially(refusals, async ([request, refusal]) => {
    await expect(buildReleaseAssets(checkout, target, request)).rejects.toThrow(refusal)
    expect(await pathPresent(target)).toBe(false)
  })
  const numbered: ReleaseRequest = { kind: "develop", build: "1" }
  await writeFile(join(checkout, "packages", "core", "src", "x.ts"), "changed\n")
  await expect(buildReleaseAssets(checkout, target, numbered)).rejects.toThrow(
    "has uncommitted or untracked files it would serve",
  )
  expect(await pathPresent(target)).toBe(false)
  await rm(join(checkout, INSTALL_SCRIPT))
  await commitAll(checkout, "chore: drop the install script")
  await expect(buildReleaseAssets(checkout, target, numbered)).rejects.toThrow(
    `holds no ${INSTALL_SCRIPT}, so it cannot be released`,
  )
  await mkdir(target)
  await expect(buildReleaseAssets(checkout, target, numbered)).rejects.toThrow(
    `refused: ${target} already exists`,
  )
  expect(await readdir(target)).toEqual([])
})

test("uncommitted edits to install.sh are refused by packRelease", async () => {
  const { checkout, target } = await workspace()
  await writeFile(join(checkout, INSTALL_SCRIPT), "#!/bin/sh\necho dirty\n")
  await expect(packRelease(checkout, target)).rejects.toThrow(
    "has uncommitted or untracked files it would serve",
  )
  expect(await pathPresent(target)).toBe(false)
})
