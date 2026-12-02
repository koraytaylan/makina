/**
 * The dependencies a snapshot of this workspace loads: its own `node_modules` directory, whose workspace package
 * links resolve to the snapshot's own `packages`, so a snapshot never loads the checkout's working tree.
 */
import { mkdir, readdir, readlink, stat, symlink } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { lstatIfPresent, unlessAbsent } from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { relativeInside } from "@makina/core/planPaths.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"

/** The dependency directory of the checkout and of each snapshot. */
const NODE_MODULES = "node_modules"
/** The directory holding the workspace's packages, one folder each. */
const PACKAGES = "packages"
/** A package's manifest, which names it. */
const PACKAGE_MANIFEST = "package.json"
/** Byte bound for a package manifest read to learn its name. */
const MAX_PACKAGE_MANIFEST_BYTES = 65_536
/** The first character of a scope directory's name in `node_modules`. */
const SCOPE_PREFIX = "@"

/** The names the `packages/*` manifests of `root` declare. */
async function workspacePackageNames(root: string): Promise<string[]> {
  const folders = await unlessAbsent(readdir(join(root, PACKAGES), { withFileTypes: true }), [])
  const names = await Promise.all(
    folders
      .filter((folder) => folder.isDirectory())
      .map(async (folder) => {
        const text = await readBoundedStateFile(
          join(root, PACKAGES, folder.name, PACKAGE_MANIFEST),
          MAX_PACKAGE_MANIFEST_BYTES,
        )
        const manifest = parseJsonText(text ?? "")
        if (isPlainRecord(manifest) && typeof manifest.name === "string") {
          return [manifest.name]
        }
        return []
      }),
  )
  return names.flat()
}

/**
 * Where the link at `path` points when it is a workspace package link: a target inside `checkout` but outside its
 * `node_modules`, as a path relative to `checkout`; undefined for any other entry.
 */
async function workspaceLinkTarget(checkout: string, path: string): Promise<string | undefined> {
  if (!(await lstatIfPresent(path))?.isSymbolicLink()) {
    return undefined
  }
  const target = resolve(dirname(path), await readlink(path))
  const inside = relativeInside(checkout, target)
  if (inside === undefined || relativeInside(join(checkout, NODE_MODULES), target) !== undefined) {
    return undefined
  }
  return inside
}

/**
 * Links each entry of the checkout's `source` directory into the snapshot's `target` directory: a workspace package
 * link becomes a relative link to the same path in the snapshot, a scope directory a real directory whose children
 * are linked the same way, and every other entry a link to the checkout's own.
 */
async function linkEntries(
  checkout: string,
  snapshot: string,
  source: string,
  target: string,
): Promise<void> {
  await mkdir(target, { recursive: true })
  const entries = await readdir(source, { withFileTypes: true })
  await forEachSequentially(entries, async (entry) => {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.name.startsWith(SCOPE_PREFIX) && entry.isDirectory()) {
      await linkEntries(checkout, snapshot, from, to)
      return
    }
    const workspace = await workspaceLinkTarget(checkout, from)
    if (workspace === undefined) {
      await symlink(from, to)
      return
    }
    // Relative, so the link still resolves inside the snapshot once its staging directory is renamed into place.
    await symlink(relative(target, join(snapshot, workspace)), to)
  })
}

/**
 * Gives `snapshot`, an export of a commit of `checkout`, its own `node_modules` directory: the checkout's dependencies
 * linked, never copied, and each workspace package resolved to the snapshot's own `packages`.
 * @throws {Error} A refusal, before anything is linked, when the checkout has no `node_modules` or no workspace link
 *   for a package the snapshot's `packages/*` manifests name: a snapshot of it would not load.
 */
async function linkSnapshotDependencies(checkout: string, snapshot: string): Promise<void> {
  const install = `run bun install in ${checkout}, then try again`
  if (!(await unlessAbsent(stat(join(checkout, NODE_MODULES))))?.isDirectory()) {
    throw new Error(
      refusalOf(
        `${checkout} has no ${NODE_MODULES} directory, so a snapshot of it would not load; ${install}`,
      ),
    )
  }
  await forEachSequentially(await workspacePackageNames(snapshot), async (name) => {
    if ((await workspaceLinkTarget(checkout, join(checkout, NODE_MODULES, name))) === undefined) {
      throw new Error(
        refusalOf(
          `${join(checkout, NODE_MODULES)} holds no link for the workspace package ${name}, so a snapshot of ${checkout} would not load; ${install}`,
        ),
      )
    }
  })
  await linkEntries(checkout, snapshot, join(checkout, NODE_MODULES), join(snapshot, NODE_MODULES))
}

export { linkSnapshotDependencies, NODE_MODULES }
