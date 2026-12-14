import { readlinkSync, realpathSync } from "node:fs"
import { readlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, sep } from "node:path"
import process from "node:process"
import { isAbsentPathError, lstatIfPresent, lstatSyncIfPresent, unlessAbsent } from "./fsPath.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** Dangling symbolic links followed in one canonicalization before it fails closed. */
const MAX_SYMLINK_HOPS = 40

/** The segment that names the parent of the directory before it. */
const PARENT_SEGMENT = ".."

/**
 * One position of a canonical walk: the path reached, which holds no link, the segments still to take
 * below it, the first of which is never `..`, and the dangling links followed.
 */
interface WalkStep {
  readonly reached: string
  readonly pending: readonly string[]
  readonly hops: number
}

/** The segments of a path or of a link's target, without the empty and `.` ones, which name nothing. */
function segmentsOf(path: string): string[] {
  return path.split(sep).filter((segment) => segment !== "" && segment !== ".")
}

/**
 * A walk position with the `..` segments at its head taken. `reached` holds no link, so its parent as
 * text is the directory the kernel steps to; below a missing segment nothing exists, so no link does.
 */
function walkStep(reached: string, pending: readonly string[], hops: number): WalkStep {
  let from = reached
  let taken = 0
  while (pending[taken] === PARENT_SEGMENT) {
    from = dirname(from)
    taken += 1
  }
  return { reached: from, pending: pending.slice(taken), hops }
}

/**
 * The walk's first position: the root, with every segment still to take. A relative path starts at the
 * working directory.
 */
function startWalk(path: string): WalkStep {
  if (isAbsolute(path)) {
    return walkStep(sep, segmentsOf(path), 0)
  }
  return walkStep(sep, segmentsOf(`${process.cwd()}${sep}${path}`), 0)
}

/** The path of the walk's next segment, or undefined once every segment is taken. */
function nextEntry(step: WalkStep): string | undefined {
  const name = step.pending.at(0)
  if (name === undefined) {
    return
  }
  return join(step.reached, name)
}

/** The position after the kernel resolved the walk's next segment to `real`. */
function stepInto(step: WalkStep, real: string): WalkStep {
  return walkStep(real, step.pending.slice(1), step.hops)
}

/**
 * The position after `entry`, the walk's next segment, proved absent. A dangling symbolic link is
 * followed within the hop bound: its target's segments are taken next, from the directory that holds
 * the link, or from the root for an absolute target. Any other segment is missing and is kept as named.
 * @throws {Error} An `ELOOP` error once the walk has followed {@link MAX_SYMLINK_HOPS} dangling links.
 */
function stepPastAbsent(step: WalkStep, entry: string, target: string | undefined): WalkStep {
  const rest = step.pending.slice(1)
  if (target === undefined) {
    return walkStep(entry, rest, step.hops)
  }
  if (step.hops >= MAX_SYMLINK_HOPS) {
    throw symlinkChainError(entry)
  }
  let from = step.reached
  if (isAbsolute(target)) {
    from = sep
  }
  return walkStep(from, [...segmentsOf(target), ...rest], step.hops + 1)
}

/**
 * `realpath(3)` of `path`, which takes every `..` after the links before it, or undefined when the path
 * is absent.
 */
function realpathSyncIfPresent(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (isAbsentPathError(error)) {
      return
    }
    throw error
  }
}

/** The target of the symbolic link at `path`, or undefined when no link is there. */
function linkTargetSync(path: string): string | undefined {
  if (lstatSyncIfPresent(path)?.isSymbolicLink()) {
    return readlinkSync(path)
  }
}

/** {@link linkTargetSync} on the async filesystem APIs. */
async function linkTarget(path: string): Promise<string | undefined> {
  if ((await lstatIfPresent(path))?.isSymbolicLink()) {
    return readlink(path)
  }
}

/**
 * The path the kernel would open for `path`, which may not exist, so a link inside a checkout cannot
 * smuggle a write out of it. An existing path is `realpath(3)`'s answer. An absent one is walked from the
 * root one segment at a time, each existing segment resolved by `realpath(3)`, so no `..` is ever taken as
 * text across a link: a dangling link is followed to its target, which may lie outside the checkout, and a
 * missing segment is kept as named. Only an absent path is walked; every other failure propagates.
 * {@link canonicalPath} is the same resolution on the event loop's async APIs, sharing its
 * classification with this walk.
 * @throws {Error} The failure of a non-absent path, or an `ELOOP` error once the walk has followed
 * {@link MAX_SYMLINK_HOPS} dangling links.
 */
function canonicalPathSync(path: string): string {
  const whole = realpathSyncIfPresent(path)
  if (whole !== undefined) {
    return whole
  }
  let step = startWalk(path)
  let entry = nextEntry(step)
  while (entry !== undefined) {
    const real = realpathSyncIfPresent(entry)
    if (real === undefined) {
      step = stepPastAbsent(step, entry, linkTargetSync(entry))
    } else {
      step = stepInto(step, real)
    }
    entry = nextEntry(step)
  }
  return step.reached
}

function walkCanonical(initial: WalkStep): Promise<string> {
  let step = initial
  return repeatSequentially(async () => {
    const entry = nextEntry(step)
    if (entry === undefined) {
      return step.reached
    }
    const real = await unlessAbsent(realpath(entry))
    if (real === undefined) {
      step = stepPastAbsent(step, entry, await linkTarget(entry))
    } else {
      step = stepInto(step, real)
    }
    return REPEAT
  })
}

/**
 * {@link canonicalPathSync} as a promise: the same resolution and the same rejections, run on the
 * async filesystem APIs so the event loop is never blocked by a walk.
 */
async function canonicalPath(path: string): Promise<string> {
  const whole = await unlessAbsent(realpath(path))
  if (whole !== undefined) {
    return whole
  }
  return walkCanonical(startWalk(path))
}

/**
 * Resolves `relativePath` under `canonicalBase` (already canonicalized so it contains no symlink) without
 * walking ancestors from `/` when the target does not exist yet.
 */
async function canonicalPathFromBase(canonicalBase: string, relativePath: string): Promise<string> {
  if (relativePath === "") {
    return canonicalBase
  }
  const whole = await unlessAbsent(realpath(`${canonicalBase}${sep}${relativePath}`))
  if (whole !== undefined) {
    return whole
  }
  return walkCanonical(walkStep(canonicalBase, segmentsOf(relativePath), 0))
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

export { canonicalPath, canonicalPathFromBase, canonicalPathSync, canonicalPaths, MAX_SYMLINK_HOPS }
