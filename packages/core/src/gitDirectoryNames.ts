/**
 * The names Git gives the entries that decide which Git directory, and which configuration, a working tree
 * reads. Pure: the runner (gitProcess.ts) and the role sandbox (roleConfinementScope.ts) read them here.
 */

/** A working tree's own Git entry: its Git directory, or in a linked checkout the file that names it. */
const GIT_ENTRY = ".git"

/** In a linked checkout's Git directory, the file that names the shared Git directory, whose `config` Git reads. */
const COMMON_DIRECTORY_FILE = "commondir"

/** A checkout's own configuration, which Git reads once the repository enables worktree configuration. */
const WORKTREE_CONFIGURATION = "config.worktree"

export { COMMON_DIRECTORY_FILE, GIT_ENTRY, WORKTREE_CONFIGURATION }
