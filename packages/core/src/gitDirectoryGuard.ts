/** The look the runner takes at a working tree's Git entry before it starts Git there (gitProcess.ts). */
import type { Stats } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { refusalOf } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { COMMON_DIRECTORY_FILE, GIT_ENTRY } from "./gitDirectoryNames.ts"

/** A working tree's Git entry, with what it is. */
interface GitEntry {
  path: string
  stats: Stats
}

/** The nearest Git entry at or above `directory`, which is where Git finds a working tree's repository. */
async function nearestGitEntry(directory: string): Promise<GitEntry | undefined> {
  const path = join(directory, GIT_ENTRY)
  const stats = await lstatIfPresent(path)
  if (stats !== undefined) {
    return { path, stats }
  }
  const parent = dirname(directory)
  if (parent === directory) {
    return undefined
  }
  return nearestGitEntry(parent)
}

/**
 * Refuses to start Git in a working tree whose `.git` directory holds a `commondir` file. That file names
 * another directory as the one whose `config` Git reads, and Git writes one only into a linked checkout's
 * Git directory, which its working tree names by a `.git` file. A role that writes its main working tree's
 * Git directory could make one, where its sandbox cannot refuse a file that does not exist yet
 * (sharedGitPathsHeld in roleConfinementScope.ts), and the host would then run Git under configuration
 * that role wrote.
 * @throws {Error} A refusal naming the file.
 */
async function refuseRedirectedGitDirectory(cwd: string): Promise<void> {
  const found = await nearestGitEntry(cwd)
  if (found === undefined) {
    return
  }
  const entry = found.path
  const redirect = join(entry, COMMON_DIRECTORY_FILE)
  if ((await lstatIfPresent(redirect)) !== undefined) {
    throw new Error(
      refusalOf(
        `${redirect} names another directory as the one whose configuration Git reads in ${dirname(entry)}, and Git writes no such file into a working tree's .git directory; makina starts no Git there: remove ${redirect} and run again`,
      ),
    )
  }
}

/** The longest `.git` file read: a line that names a Git directory. */
const MAX_GIT_FILE_BYTES = 4096

/** The word a linked checkout's `.git` file starts its line with. */
const GIT_FILE_PREFIX = "gitdir:"

/**
 * Whether `cwd` is in a linked checkout: a working tree whose `.git` is a file naming a Git directory that
 * holds a `commondir` file, as `git worktree add` makes one. Any other working tree, whether its `.git` is a
 * directory or a file naming a Git directory of its own, is the person's. A working tree whose kind cannot be
 * told (no `.git` found, a `.git` that is neither a directory nor a file, one that cannot be read or does not
 * name a directory) counts as linked, so it is judged.
 */
async function inLinkedCheckout(cwd: string): Promise<boolean> {
  try {
    const found = await nearestGitEntry(cwd)
    if (found === undefined || found.stats.isSymbolicLink()) {
      return true
    }
    if (found.stats.isDirectory()) {
      return false
    }
    const text = await readBoundedStateFile(found.path, MAX_GIT_FILE_BYTES)
    const line = text?.split("\n")[0] ?? ""
    if (!line.startsWith(GIT_FILE_PREFIX)) {
      return true
    }
    const gitDirectory = resolve(dirname(found.path), line.slice(GIT_FILE_PREFIX.length).trim())
    return (await lstatIfPresent(join(gitDirectory, COMMON_DIRECTORY_FILE))) !== undefined
  } catch {
    return true
  }
}

export { inLinkedCheckout, nearestGitEntry, refuseRedirectedGitDirectory }
