import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import {
  CARGO_BUILD_TARGET_DIR_KEY,
  CARGO_TARGET_DIR_KEY,
  GIT_OPTIONAL_LOCKS_KEY,
  TMPDIR_KEY,
} from "./externalKeys.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { sha256Hex } from "./sha256.ts"

/** The cache directory Makina owns under the home directory. */
export function cacheRoot(): string {
  return join(homedir(), ".cache", "makina")
}

/** Directory-name prefix of each per-call scratch directory under a build directory. */
export const SCRATCH_PREFIX = "scratch-"

/** The bash every host-run shell command runs under, by absolute path. */
export const BASH_PROGRAM = "/bin/bash"

/** `value` as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", () => `'\\''`)}'`
}

/**
 * One checkout's build-directory name under {@link buildRoot}: a lowercase SHA-256
 * hex key, sized from {@link sha256Hex} itself so the pattern cannot drift from it.
 */
export const BUILD_KEY = new RegExp(`^[0-9a-f]{${sha256Hex("").length}}$`, "u")

/**
 * Shared root holding every checkout's build directory. Read on each call because
 * the home directory can change at runtime (tests override `HOME`).
 */
export function buildRoot(): string {
  return join(cacheRoot(), "build")
}

/**
 * Root of the fixture directories Makina creates outside any checkout: `fixtures` under
 * {@link cacheRoot}, read on each call like {@link buildRoot}. It never follows TMPDIR, because a
 * factory role's writable TMPDIR tree would then contain its own fixtures.
 */
export function fixtureScratchRoot(): string {
  return join(cacheRoot(), "fixtures")
}

/**
 * The process's own TMPDIR when it is a task directory under the home cache, else undefined. A factory role's
 * shell sees the home cache read-only and its TMPDIR as a private writable tree, so the test state home follows
 * TMPDIR there. Any other TMPDIR, such as /tmp, is never used.
 */
export function taskScratchRoot(
  environment: HostEnvironment = hostEnvironment(),
): string | undefined {
  const tmp = environment.TMPDIR ?? ""
  if (!tmp.startsWith(`${join(homedir(), ".cache")}/`)) {
    return undefined
  }
  return tmp
}

/** Stable per-checkout artifacts shared by its sequential developer, gate, and reviewer. */
export function buildDirectory(worktree: string): string {
  return join(buildRoot(), sha256Hex(resolve(worktree)))
}

/**
 * Delete a checkout's build directory, including its Cargo target output; callers
 * run this once the checkout itself is removed, so no artifacts outlive it.
 * Missing directories are success.
 */
export function removeBuildDirectory(worktree: string): Promise<void> {
  return rm(buildDirectory(worktree), { recursive: true, force: true })
}

/**
 * Isolate Cargo artifacts and disposable scratch space without copying or hardlinking
 * caches; `scratch` is the fresh directory that `variables.TMPDIR` names and `dispose`
 * deletes. The target directory is named twice: `CARGO_BUILD_TARGET_DIR` still
 * outranks a user-level `target-dir` setting when a command unsets
 * `CARGO_TARGET_DIR`, so the checkout's own build output is never bypassed. Git's optional
 * locks are off, so a role's or gate's `git status` or `git diff` never takes an `index.lock`
 * that a host landing in the same checkout would then find, or that a killed command leaves.
 */
export async function executionEnvironment(worktree: string): Promise<{
  variables: Record<string, string>
  scratch: string
  dispose: () => Promise<void>
}> {
  const directory = buildDirectory(worktree)
  await mkdir(directory, { recursive: true })
  const scratch = await mkdtemp(join(directory, SCRATCH_PREFIX))
  return {
    variables: executionVariables(directory, scratch),
    scratch,
    dispose: () => rm(scratch, { recursive: true, force: true }),
  }
}

/** Use the stable scratch prefix for a proof and the freshly allocated directory for execution. */
export function executionVariables(
  directory: string,
  scratch = join(directory, SCRATCH_PREFIX),
): Record<string, string> {
  return {
    [CARGO_TARGET_DIR_KEY]: join(directory, "target"),
    [CARGO_BUILD_TARGET_DIR_KEY]: join(directory, "target"),
    [TMPDIR_KEY]: scratch,
    [GIT_OPTIONAL_LOCKS_KEY]: "0",
  }
}
