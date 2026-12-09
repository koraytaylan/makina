import { execFile } from "node:child_process"
import { appendFile, chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { join, sep } from "node:path"
import process from "node:process"
import { buildDirectory, fixtureScratchRoot, removeBuildDirectory } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"

/**
 * Every {@link scratchDirectories} list, drained after each test by the preload's
 * `afterEach` (packages/core/test/stateIsolation.ts), which runs for every test file. A hook registered
 * where a shared fixture module calls {@link scratchDirectories} would bind only to the
 * first test file importing it in a worker, and every later file's fixtures would leak.
 */
const scratchLists: string[][] = []

/** A path component naming Git metadata, which no gate ever runs inside. */
const GIT_METADATA = ".git"
/**
 * The local settings of a fixture repository: a test identity and commit signing off, in Git's
 * own configuration syntax, so the suite's thousands of fixtures start no `git config` each.
 */
const TEST_REPOSITORY_CONFIG = [
  "[user]",
  "\temail = test@example.invalid",
  "\tname = test",
  "[commit]",
  "\tgpgsign = false",
  "",
].join("\n")
/** How long {@link sh} lets a command run before it kills it: far longer than any fixture command takes. */
const SH_TIMEOUT_MS = 30_000
/** The exit code {@link sh} reports for a command it killed at its deadline, as `timeout(1)` does. */
const SH_TIMED_OUT_CODE = 124

/** Radix of file mode notation. */
const OCTAL = 8
/** Owner read and execute only: the directory's entries cannot be deleted. */
export const UNDELETABLE_ENTRIES = 0o500
/** Owner read, write and execute. */
export const OWNER_ALL = 0o700
/** No permission bits: a file or directory any non-root owner can neither read nor search. */
export const NO_ACCESS_MODE = 0o000
/** Owner read/write/execute plus group and world read/execute: a runnable script or Git hook. */
export const EXECUTABLE_MODE = 0o755
/** Group- and world-readable bits that a umask normally strips from a creation mode. */
export const SHARED_FILE_MODE = 0o664
/** Owner read and write, everyone else read: the mode a new file gets under the common umask 022. */
export const READ_WRITE_MODE = 0o644
/** Root bypasses permission bits, so a fixture that relies on EACCES cannot fail as root. */
export const RUNS_AS_ROOT = process.getuid?.() === 0
/** Every permission bit; a umask of this minus a mode leaves only that mode. */
export const PERMISSION_BITS = 0o777
/** Shell command that pins an undeletable entry beside its checkout in the scratch directory. */
export const LOCK_SCRATCH_COMMAND = `mkdir ../locked && touch ../locked/pinned.txt && chmod ${UNDELETABLE_ENTRIES.toString(OCTAL)} ../locked`

/**
 * Delete the per-checkout build directory (under `~/.cache/makina/build`) of a
 * fixture root and of every directory beneath it outside Git metadata, so gates,
 * shells and scratch checkouts run anywhere in the fixture leave no empty build
 * directories behind. Call it before deleting the fixture itself, because the
 * build directory is keyed by checkout path and the walk needs the tree; a fixture
 * that is already gone still has its own root's build directory removed.
 */
export async function removeFixtureBuildDirectories(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((directory) => !directory.slice(root.length).split(sep).includes(GIT_METADATA))
  await Promise.all([root, ...directories].map(removeBuildDirectory))
}

/** Remove each fixture's build directories, then the fixture itself. */
export async function removeFixtures(roots: readonly string[]): Promise<void> {
  await Promise.all(
    roots.map(async (root) => {
      await removeFixtureBuildDirectories(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
}

/** Remove every fixture a {@link scratchDirectories} factory made during the finished test, with its build directories. */
export function removeScratchDirectories(): Promise<void> {
  return removeFixtures(scratchLists.flatMap((directories) => directories.splice(0)))
}

/**
 * A factory of fresh `prefix`-named fixture directories under the Makina cache, never
 * the system temporary directory, each removed after the test that made it. It may be
 * called at a test file's or a shared fixture module's top level alike.
 */
export function scratchDirectories(prefix: string): () => Promise<string> {
  const directories: string[] = []
  scratchLists.push(directories)
  return scratchInto(directories, prefix)
}

/**
 * A factory of fresh `prefix`-named fixture directories under the Makina cache, each
 * recorded in `directories` for the caller to remove with {@link removeFixtures}. It
 * registers no lifecycle hook, so a helper module that owns `directories` must not
 * register one at import time: Bun evaluates a shared module once per process, so only
 * the first test file to import it would get the `afterEach`, and every later file's
 * fixtures would leak. Each test file that makes fixtures drains the list in its own
 * `afterEach`. `root` names the parent directory, read on each call; it defaults to {@link fixtureScratchRoot}.
 */
export function scratchInto(
  directories: string[],
  prefix: string,
  root: () => string = fixtureScratchRoot,
): () => Promise<string> {
  return async () => {
    await mkdir(root(), { recursive: true })
    const directory = await mkdtemp(join(root(), prefix))
    directories.push(directory)
    return directory
  }
}

/** Make every scratch entry {@link LOCK_SCRATCH_COMMAND} pinned under `root`'s build directory deletable again. */
export async function unlockScratch(root: string): Promise<void> {
  const build = buildDirectory(root)
  const entries = await readdir(build).catch(() => [])
  await Promise.all(
    entries.map((entry) => chmod(join(build, entry, "locked"), OWNER_ALL).catch(() => undefined)),
  )
}

/**
 * Initialize a fixture repository on `branch` with a local test identity and
 * commit signing off, so fixture commits never depend on the user's Git config.
 */
export async function initTestRepository(root: string, branch = "main"): Promise<void> {
  await gitOk(root, ["init", "-q", "-b", branch])
  await appendFile(join(root, GIT_METADATA, "config"), TEST_REPOSITORY_CONFIG)
}

/**
 * Run `command` with bash in `cwd`, resolving its exit code (0 on success) and
 * combined stdout and stderr instead of rejecting on a non-zero exit. A command
 * still running after {@link SH_TIMEOUT_MS} is killed and reported with code
 * {@link SH_TIMED_OUT_CODE}, so a hung fixture fails its test instead of stalling it.
 */
export function sh(cwd: string, command: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      "/bin/bash",
      ["-c", command],
      { cwd, timeout: SH_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error?.killed) {
          resolve({
            code: SH_TIMED_OUT_CODE,
            output: `${stdout}\n${stderr}\nkilled after ${SH_TIMEOUT_MS} ms`,
          })
          return
        }
        resolve({
          code: (error as { code?: number } | null)?.code ?? 0,
          output: `${stdout}\n${stderr}`,
        })
      },
    )
  })
}
