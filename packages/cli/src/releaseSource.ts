/**
 * A snapshot made from a release: the unpacked `makina` package, which has neither a Git history nor a `node_modules`
 * that stays. Its served files are copied into the snapshot, the snapshot is named by the package version and a digest
 * of what it serves, and its dependencies are installed inside it with Bun from the lockfile the package ships, so the
 * snapshot owns everything it loads.
 */
import { createHash } from "node:crypto"
import { copyFile, cp, lstat, readdir, readFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { errorCode, refusalOf } from "@makina/core/errorMessage.ts"
import { codePointPrefix, excerpt } from "@makina/core/excerpt.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { runShell } from "@makina/core/runShell.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { frameRecord } from "@makina/core/snapshotEntries.ts"
import type { SnapshotSource } from "./snapshotSource.ts"

/**
 * The workspace's own root manifest, which a release ships under this name beside the package's manifest and each
 * snapshot gets back as its `package.json`, so the shipped lockfile matches it exactly.
 */
const RELEASE_WORKSPACE_MANIFEST = "makina-workspace.json"
const INSTALL_SCRIPT = "install.sh"
/** A package's manifest, the release's own among them. */
const PACKAGE_MANIFEST = "package.json"
/**
 * What a release serves to a snapshot as it is: the packages, the Claude Code manifest and hooks, Bun's settings and
 * lockfile, and the TypeScript settings Bun compiles the packages' JSX modules with.
 */
const RELEASE_SERVED = [
  ".claude-plugin",
  "hooks",
  INSTALL_SCRIPT,
  "packages",
  "bunfig.toml",
  "bun.lock",
  "tsconfig.json",
] as const
/** The error code of a served path that is a file, which is listed as itself. */
const NOT_A_DIRECTORY = "ENOTDIR"
/** Installed dependencies, never part of what a release serves. */
const NODE_MODULES = "node_modules"
/** Marker written once `install.sh` finishes installing `node_modules` for a release. */
const INSTALLED_MODULES_MARKER = ".makina-installed"
/** Workspace link expected inside a complete release `node_modules`. */
const CORE_WORKSPACE_LINK = join("@makina", "core")
/** How many hexadecimal digits of the digest a snapshot's name carries. */
const DIGEST_NAME_LENGTH = 16
/** Byte bound for the release manifest read to learn its version. */
const MAX_RELEASE_MANIFEST_BYTES = 65_536
/** The longest a snapshot's dependency install may take. */
const INSTALL_TIMEOUT_MS = 600_000
/** How much of a failed install's output a refusal quotes. */
const INSTALL_OUTPUT_EXCERPT = 4000
/**
 * The dependency install: the lockfile exactly as shipped, no development dependency, the workspace's own linker,
 * and no lifecycle script of the workspace manifest, whose `install` script is the developer deploy of a checkout.
 */
const INSTALL_COMMAND =
  "bun install --frozen-lockfile --production --ignore-scripts --backend copyfile"

/** Installs a snapshot's dependencies inside it; Bun's install from the shipped lockfile unless a test passes its own. */
type DependencyInstaller = (snapshot: string) => Promise<void>

/** Whether `directory` is an unpacked release rather than a checkout: it ships the workspace manifest. */
function isRelease(directory: string): Promise<boolean> {
  return pathPresent(join(directory, RELEASE_WORKSPACE_MANIFEST))
}

/**
 * The version the release at `directory` declares.
 * @throws {Error} A refusal naming the manifest when it cannot be read or declares no version.
 */
async function releaseVersion(directory: string): Promise<string> {
  const path = join(directory, PACKAGE_MANIFEST)
  const manifest = parseJsonText(
    (await readBoundedStateFile(path, MAX_RELEASE_MANIFEST_BYTES)) ?? "",
  )
  if (!(isPlainRecord(manifest) && typeof manifest.version === "string" && manifest.version)) {
    throw new Error(
      refusalOf(
        `${path} declares no version, so it is no makina release; install from a release package`,
      ),
    )
  }
  return manifest.version
}

/**
 * Refuses a release that lacks a path it must serve, naming the first one missing.
 * @throws {Error} The refusal.
 */
async function requireReleaseFiles(directory: string): Promise<void> {
  const present = await Promise.all(
    [...RELEASE_SERVED, RELEASE_WORKSPACE_MANIFEST].map((name) =>
      pathPresent(join(directory, name)),
    ),
  )
  const missing = [...RELEASE_SERVED, RELEASE_WORKSPACE_MANIFEST].find(
    (_, index) => !present[index],
  )
  if (missing !== undefined) {
    throw new Error(
      refusalOf(
        `the makina release at ${directory} has no ${missing}, so nothing was installed; download the release again`,
      ),
    )
  }
}

/** Every file under `directory`'s served paths, relative to it and in code-unit order, without installed packages. */
async function servedFiles(directory: string): Promise<string[]> {
  const listed = await mapSequentially(
    [...RELEASE_SERVED, RELEASE_WORKSPACE_MANIFEST],
    async (name) => {
      const path = join(directory, name)
      const entries = await readdir(path, { recursive: true, withFileTypes: true }).catch(
        (error: unknown) => {
          if (errorCode(error) === NOT_A_DIRECTORY) {
            return
          }
          throw error
        },
      )
      if (entries === undefined) {
        return [name]
      }
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    },
  )
  return listed
    .flat()
    .filter((file) => !file.split(sep).includes(NODE_MODULES))
    .sort(compareCodeUnits)
}

/** A digest of every file the release at `directory` serves: each path and its content, length-framed. */
async function releaseDigest(directory: string): Promise<string> {
  const hash = createHash("sha256")
  const files = await servedFiles(directory)
  const contents = await mapSequentially(files, (file) => readFile(join(directory, file)))
  files.forEach((file, index) => {
    frameRecord(hash, file)
    frameRecord(hash, contents[index] ?? "")
  })
  return hash.digest("hex")
}

/**
 * Installs the dependencies of the snapshot at `snapshot` with Bun, from the lockfile it ships, under a deadline.
 * @throws {Error} A refusal quoting Bun's output when the install fails or runs out of time.
 */
async function bunInstall(snapshot: string): Promise<void> {
  const installed = await runShell(snapshot, INSTALL_COMMAND, undefined, INSTALL_TIMEOUT_MS)
  if (installed.code !== 0) {
    throw new Error(
      refusalOf(
        `Bun could not install makina's dependencies, so nothing was installed (${INSTALL_COMMAND} exited ${installed.code}): ${excerpt(installed.output.trim(), INSTALL_OUTPUT_EXCERPT)}`,
      ),
    )
  }
}

/** Whether `modules` is an existing directory already populated for the release. */
async function hasInstalledModules(modules: string): Promise<boolean> {
  const isDirectory = await lstat(modules).then(
    (entry) => entry.isDirectory(),
    () => false,
  )
  if (!isDirectory) {
    return false
  }
  const [marked, linked] = await Promise.all([
    pathPresent(join(modules, INSTALLED_MODULES_MARKER)),
    pathPresent(join(modules, CORE_WORKSPACE_LINK)),
  ])
  return marked && linked
}

/**
 * The snapshot of the release at `directory`, named `<version>-<digest>`: its served files copied, its workspace
 * manifest written back as `package.json`, and its dependencies installed by `install` (reusing an existing
 * `node_modules` directory under `bunInstall` so `install.sh` does not run `bun install` twice).
 */
function releaseSource(
  directory: string,
  install: DependencyInstaller = bunInstall,
): SnapshotSource {
  return {
    name: async () => {
      await requireReleaseFiles(directory)
      const [version, digest] = await Promise.all([
        releaseVersion(directory),
        releaseDigest(directory),
      ])
      return `${version}-${codePointPrefix(digest, DIGEST_NAME_LENGTH)}`
    },
    fill: async (staging) => {
      await mapSequentially(RELEASE_SERVED, (name) =>
        cp(join(directory, name), join(staging, name), {
          recursive: true,
          filter: (source) => !relative(directory, source).split(sep).includes(NODE_MODULES),
        }),
      )
      await copyFile(join(directory, RELEASE_WORKSPACE_MANIFEST), join(staging, PACKAGE_MANIFEST))
      const modules = join(directory, NODE_MODULES)
      if (install === bunInstall && (await hasInstalledModules(modules))) {
        await cp(modules, join(staging, NODE_MODULES), { recursive: true, verbatimSymlinks: true })
        return
      }
      await install(staging)
    },
  }
}

export type { DependencyInstaller }
export {
  bunInstall,
  INSTALL_SCRIPT,
  INSTALLED_MODULES_MARKER,
  isRelease,
  RELEASE_SERVED,
  RELEASE_WORKSPACE_MANIFEST,
  releaseSource,
}
