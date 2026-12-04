/**
 * Assembles the publishable `makina` package from a commit of this checkout, into a directory outside it: the served
 * sources of the packages (no tests, fixtures or development tooling), the Claude Code manifest and hooks, the
 * workspace manifest under its release name, Bun's settings, the lockfile, the workspace's `tsconfig.json` extended to
 * map the command line's workspace imports onto the shipped sources (a package installed by `npx` has no workspace
 * links), and a generated `package.json`. Nothing is published: the caller is told what `npm pack` and `npm publish` would run.
 */
import { randomUUID } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { RELEASE_SERVED, RELEASE_WORKSPACE_MANIFEST } from "@makina/cli/releaseSource.ts"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { relativeInside } from "@makina/core/planPaths.ts"
import { runShell } from "@makina/core/runShell.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"

/** The folder of the workspace's packages, one folder each. */
const PACKAGES = "packages"
/** A package's manifest. */
const PACKAGE_MANIFEST = "package.json"
/**
 * The workspace's TypeScript settings, which Bun reads to compile the packages' JSX modules; a release extends them
 * with the module resolution of the shipped command line.
 */
const RELEASE_TSCONFIG = "tsconfig.json"
/** The workspace's files a release is made from, as the commit holds them. */
const RELEASE_SOURCES = [
  PACKAGES,
  ".claude-plugin",
  "hooks",
  PACKAGE_MANIFEST,
  "bunfig.toml",
  RELEASE_TSCONFIG,
]
/** The lockfile, which Git ignores, so it is taken from the checkout as installed. */
const LOCKFILE = "bun.lock"
/** The packages' test folders: never part of a release. */
const TEST_FOLDER = "test"
/** The export that maps every subpath of a package onto its sources. */
const WILDCARD_EXPORT = "./*"
/** The command line's package, whose manifest names the version, the oldest Bun and the launcher. */
const CLI_PACKAGE = join(PACKAGES, "cli")
/** The published package's name. */
const RELEASE_NAME = "makina"
/** The oldest Node that runs the launcher. */
const MINIMUM_NODE = ">=18"
/** Name of the Git archive a release is extracted from. */
const ARCHIVE_NAME = "release.tar"
/** The name prefix of a release being assembled beside its target. */
const STAGING_PREFIX = ".staging-release-"

/** A package manifest, as much of it as a release reads. */
interface Manifest {
  readonly name?: string
  readonly version?: string
  readonly engines?: Record<string, string>
  readonly bin?: Record<string, string>
  readonly dependencies?: Record<string, string>
  readonly exports?: Record<string, string>
}

async function readManifest(path: string): Promise<Manifest> {
  return JSON.parse(await readFile(path, "utf8")) as Manifest
}

/**
 * Refuses a release that would not be a commit: a served path with a change or an untracked file, a missing
 * lockfile, or a target directory inside the checkout, relative, or already present.
 * @throws {Error} The refusal, before anything is written.
 */
async function requireReleasable(checkout: string, target: string): Promise<void> {
  if (!isAbsolute(target) || relativeInside(resolve(checkout), resolve(target)) !== undefined) {
    throw new Error(
      refusalOf(
        `${target} is not an absolute path outside ${checkout}; name a directory outside the checkout`,
      ),
    )
  }
  if (await pathPresent(target)) {
    throw new Error(refusalOf(`${target} already exists; name a directory that does not exist yet`))
  }
  const pending = await gitOk(checkout, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ...RELEASE_SOURCES,
  ])
  if (pending.trim() !== "") {
    throw new Error(
      refusalOf(
        `a release is a commit, and ${checkout} has uncommitted or untracked files it would serve; commit or remove them, then pack again:\n${pending.trimEnd()}`,
      ),
    )
  }
  if (!(await pathPresent(join(checkout, LOCKFILE)))) {
    throw new Error(
      refusalOf(`${checkout} has no ${LOCKFILE}; run bun install there, then pack again`),
    )
  }
}

/** Exports the release sources of `commit` into `staging`, without the packages' test folders. */
async function exportSources(checkout: string, staging: string, commit: string): Promise<void> {
  const archive = join(staging, ARCHIVE_NAME)
  await gitOk(checkout, [
    "archive",
    "--format=tar",
    `--output=${archive}`,
    commit,
    "--",
    ...RELEASE_SOURCES,
  ])
  const extracted = await runShell(staging, `tar -xf ${ARCHIVE_NAME} && rm ${ARCHIVE_NAME}`)
  if (extracted.code !== 0) {
    throw new Error(`could not extract the release sources: ${extracted.output}`)
  }
  const packages = await readdir(join(staging, PACKAGES))
  await forEachSequentially(packages, (name) =>
    rm(join(staging, PACKAGES, name, TEST_FOLDER), { recursive: true, force: true }),
  )
}

/**
 * The workspace's TypeScript settings in `staging`, extended with the module resolution of the shipped command line:
 * each workspace package it depends on, mapped onto that package's shipped sources through its `./*` export, as the
 * workspace links would resolve it (a package installed by `npx` has none).
 */
async function releaseTsconfig(staging: string, cli: Manifest): Promise<string> {
  const folders = (await readdir(join(staging, PACKAGES))).map((name) => join(PACKAGES, name))
  const manifests = await Promise.all(
    folders.map((folder) => readManifest(join(staging, folder, PACKAGE_MANIFEST))),
  )
  const paths = Object.keys(cli.dependencies ?? {}).flatMap((name) => {
    const index = manifests.findIndex((manifest) => manifest.name === name)
    const target = manifests[index]?.exports?.[WILDCARD_EXPORT]
    if (target === undefined) {
      return []
    }
    return [[`${name}/*`, [`./${join(folders[index] ?? "", target)}`]] as const]
  })
  const workspace = JSON.parse(await readFile(join(staging, RELEASE_TSCONFIG), "utf8")) as {
    compilerOptions?: Record<string, unknown>
  }
  const compilerOptions = { ...workspace.compilerOptions, paths: Object.fromEntries(paths) }
  return `${JSON.stringify({ ...workspace, compilerOptions }, null, 2)}\n`
}

/** The published package's manifest: makina's version and launcher, what it ships and the runtimes it needs. */
function releaseManifest(cli: Manifest): string {
  const [launcher = ""] = Object.values(cli.bin ?? {})
  const manifest = {
    name: RELEASE_NAME,
    version: cli.version,
    description: "A software factory for Claude Code and OpenCode.",
    type: "module",
    bin: Object.fromEntries([[RELEASE_NAME, join(CLI_PACKAGE, launcher)]]),
    files: [...RELEASE_SERVED, RELEASE_WORKSPACE_MANIFEST],
    engines: { ...cli.engines, node: MINIMUM_NODE },
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

/**
 * The command line's manifest as the release in `staging` declares it: as committed, or rewritten there with
 * `version`, so the shipped command line and the generated manifest name the same version.
 */
async function releaseCliManifest(staging: string, version: string | undefined): Promise<Manifest> {
  const path = join(staging, CLI_PACKAGE, PACKAGE_MANIFEST)
  const committed = await readManifest(path)
  if (version === undefined) {
    return committed
  }
  const stamped = { ...committed, version }
  await writeFile(path, `${JSON.stringify(stamped, null, 2)}\n`)
  return stamped
}

/** Writes the release's files into `staging`: the sources of `commit`, the lockfile and the generated files. */
async function assembleRelease(
  checkout: string,
  staging: string,
  commit: string,
  version: string | undefined,
): Promise<void> {
  await exportSources(checkout, staging, commit)
  await rename(join(staging, PACKAGE_MANIFEST), join(staging, RELEASE_WORKSPACE_MANIFEST))
  await copyFile(join(checkout, LOCKFILE), join(staging, LOCKFILE))
  const cli = await releaseCliManifest(staging, version)
  await writeFile(join(staging, RELEASE_TSCONFIG), await releaseTsconfig(staging, cli))
  await writeFile(join(staging, PACKAGE_MANIFEST), releaseManifest(cli))
}

/**
 * Packs the release of `checkout`'s `HEAD` into the new directory `target`, assembled under a staging name beside it
 * and renamed into place, so a refused or failed pack leaves nothing. The release declares the commit's version unless
 * `version` names another. Returns the lines that report it.
 */
async function packRelease(checkout: string, target: string, version?: string): Promise<string[]> {
  await requireReleasable(checkout, target)
  const commit = await revParse(checkout, "HEAD")
  await mkdir(dirname(target), { recursive: true })
  const staging = join(dirname(target), `${STAGING_PREFIX}${randomUUID()}`)
  await mkdir(staging)
  try {
    await assembleRelease(checkout, staging, commit, version)
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return [
    `Packed makina from commit ${commit} into ${target}.`,
    `To see what npm would publish: cd ${target} && npm pack --dry-run`,
    `To publish it (this script never does): cd ${target} && npm publish`,
  ]
}

export { CLI_PACKAGE, PACKAGE_MANIFEST, packRelease, readManifest }
