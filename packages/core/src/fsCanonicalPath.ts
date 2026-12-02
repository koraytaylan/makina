import { readlinkSync, realpathSync } from "node:fs"
import { readlink, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { isAbsentPathError, lstatIfPresent, lstatSyncIfPresent } from "./fsPath.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** Symbolic links followed in one canonicalization before it fails closed (a dangling chain). */
const MAX_SYMLINK_HOPS = 40

/** One position of a canonical walk: the path to resolve, the segments still appended to it, and the links spent. */
interface WalkStep {
  readonly path: string
  readonly missing: readonly string[]
  readonly hops: number
}

/** The walk's first position: the path itself, with no segments appended and no link followed. */
function startWalk(path: string): WalkStep {
  return { path, missing: [], hops: 0 }
}

/** Whether a failure to resolve the step's path lets the walk move up past it: only an absent path with a parent. */
function walksPast(step: WalkStep, error: unknown): boolean {
  return isAbsentPathError(error) && dirname(step.path) !== step.path
}

/**
 * The position after the step's path proved absent. A symbolic link is followed to its target, which
 * may lie outside the checkout, within the hop bound; any other segment moves to its parent.
 * @throws {Error} An `ELOOP` error once the link chain exceeds {@link MAX_SYMLINK_HOPS}.
 */
function stepPastAbsent(step: WalkStep, symlinkTarget: string | undefined): WalkStep {
  const { path, missing, hops } = step
  if (symlinkTarget === undefined) {
    return { path: dirname(path), missing: [basename(path), ...missing], hops }
  }
  if (hops >= MAX_SYMLINK_HOPS) {
    throw symlinkChainError(path)
  }
  return { path: resolve(dirname(path), symlinkTarget), missing, hops: hops + 1 }
}

/**
 * The canonical form of a path that may not exist: its deepest existing ancestor resolved through
 * links, with the missing segments appended, so a link inside a checkout cannot smuggle a write out
 * of it. A dangling link is followed to its target, which may lie outside the checkout. Only an
 * absent path walks upward; every other failure propagates. {@link canonicalPath} is the same
 * resolution on the event loop's async APIs, sharing its classification with this walk.
 * @throws {Error} The failure of a non-absent path, or an `ELOOP` error once the chain exceeds
 * {@link MAX_SYMLINK_HOPS}.
 */
function canonicalPathSync(path: string): string {
  let step = startWalk(path)
  let resolved: string | undefined
  while (resolved === undefined) {
    try {
      resolved = join(realpathSync(step.path), ...step.missing)
    } catch (error) {
      if (!walksPast(step, error)) {
        throw error
      }
      const link = lstatSyncIfPresent(step.path)
      let target: string | undefined
      if (link?.isSymbolicLink()) {
        target = readlinkSync(step.path)
      }
      step = stepPastAbsent(step, target)
    }
  }
  return resolved
}

/**
 * {@link canonicalPathSync} as a promise: the same resolution and the same rejections, run on the
 * async filesystem APIs so the event loop is never blocked by a walk.
 */
function canonicalPath(path: string): Promise<string> {
  let step = startWalk(path)
  return repeatSequentially(async () => {
    try {
      return join(await realpath(step.path), ...step.missing)
    } catch (error) {
      if (!walksPast(step, error)) {
        throw error
      }
      const link = await lstatIfPresent(step.path)
      let target: string | undefined
      if (link?.isSymbolicLink()) {
        target = await readlink(step.path)
      }
      step = stepPastAbsent(step, target)
      return REPEAT
    }
  })
}

/**
 * {@link canonicalPath} of each path, in order. Every rejection propagates, such as an unreadable directory
 * on the way or a symbolic link loop: only a path proven absent resolves, so a containment check never
 * treats a tree it could not resolve as absent.
 */
function canonicalPaths(paths: readonly string[]): Promise<string[]> {
  return Promise.all(paths.map((path) => canonicalPath(path)))
}

function symlinkChainError(path: string): Error {
  return Object.assign(
    new Error(`${path} is a symbolic link chain longer than ${MAX_SYMLINK_HOPS}`),
    {
      code: "ELOOP",
    },
  )
}

export { canonicalPath, canonicalPathSync, canonicalPaths, MAX_SYMLINK_HOPS }
