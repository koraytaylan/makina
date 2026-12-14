/**
 * What a role's sandboxed shell is confined to, as both sandbox mechanisms read it: the role's own trees
 * (its confinement), what it may write beyond them, what it must not reach and what a checkout-only shell
 * hides. Bubblewrap (roleSandboxBubblewrap.ts) and Seatbelt (roleSandboxSeatbelt.ts) build their views
 * from these shapes alone.
 */
import { dirname, join } from "node:path"
import { COMMON_DIRECTORY_FILE, GIT_ENTRY, WORKTREE_CONFIGURATION } from "./gitDirectoryNames.ts"
import { inPathTree } from "./planPaths.ts"

/** Where a role may write: its own checkout and worktree Git directory within the read-only repository. */
interface Confinement {
  /** The role's checkout, the one part of the repository it may write. */
  checkout: string
  /**
   * The repository's main working tree (see commonDirectoryAndOwner), read-only except the checkout inside it.
   */
  repository: string
  /** The role checkout's own Git directory, which Git updates for that checkout's index. */
  gitDirectory: string
  /**
   * The shared Git directory every worktree of the repository reports (`--git-common-dir`). Read-only to
   * the file tools and to a linked role's shell, even where the checkout is writable; a main working
   * tree's role writes it from its shell (bashWritesSharedGit). It is the main working tree's own `.git`,
   * or wherever a separate Git directory keeps it, inside or outside the checkout.
   */
  commonDirectory: string
}

/**
 * A path the sandboxed shell must not see: a directory is hidden behind an empty tmpfs, a file
 * behind /dev/null. Both must exist when the command runs.
 */
interface ConfinementMask {
  readonly path: string
  readonly kind: "directory" | "file"
}

/**
 * What a sandboxed shell may write beyond its role's own trees, all else being read-only: `writable` trees
 * (the build directory and the declared toolchains' writable trees) bound back writable, `held` paths bound
 * read-only again inside them (a pinned host program), and `scratch`, the process temporary directory, shown
 * as an empty private tmpfs. The scratch directory lies inside a writable tree, so its tmpfs is mounted after
 * those binds.
 */
interface WritableScope {
  writable: readonly string[]
  held?: readonly string[]
  scratch?: string
}

/** A sandboxed shell's scope: what it may write, the `masks` it must not reach, and the file replacing its environment. */
interface ConfinedShellScope extends WritableScope {
  masks?: readonly ConfinementMask[]
  environmentFile?: string
}

/**
 * What a checkout-only shell hides and keeps readable: `hidden` roots behind a tmpfs and `readable` paths
 * bound read-only. Its writable, held and scratch parts are a WritableScope, and `masks` are the protected
 * state the shell must not reach.
 */
interface CheckoutOnlyShellScope extends ConfinedShellScope {
  hidden: readonly string[]
  readable?: readonly string[]
}

/** The scope of a sandboxed shell that may write nothing but its role's own trees. */
const NO_WRITABLE_SCOPE: ConfinedShellScope = { writable: [] }

/**
 * The named rule for the shared Git directory of a main working tree's role: Bash may write it, so `git commit`
 * and ref updates work for the repair architect that commits there. It is writable through the checkout when
 * it lies inside it, and by a bind or a rule of its own when a separate Git directory lies outside it.
 * The file tools still refuse every path inside it (sharedGitRefusal), so only Git writes it. A linked role's
 * shared directory stays read-only to Bash.
 */
function bashWritesSharedGit(confinement: Confinement): boolean {
  return confinement.gitDirectory === confinement.commonDirectory
}

/** The repository's configuration, in its shared Git directory. */
const SHARED_CONFIGURATION = "config"

/**
 * The files that decide which Git configuration is read in a role's checkout, which neither its shell nor
 * its file tools write: the host runs Git in that checkout, and a program the configuration names would run
 * as the host, outside the role's sandbox. Each mechanism holds them read-only, in place, so each must exist.
 *
 * For a linked checkout, which is its working tree's top level, they are its `.git` file and, in its own Git
 * directory, `commondir` and `config.worktree`; the shared directory they lead to is read-only to that role
 * already. The role still writes the rest of its own Git directory, as Git must. For a main working tree's
 * role, which writes the shared Git directory from its shell (bashWritesSharedGit), it is the shared
 * `config`, beside what {@link sharedGitPathsHeld} names.
 */
function gitConfigurationFiles(confinement: Confinement): string[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  if (bashWritesSharedGit(confinement)) {
    return [join(commonDirectory, SHARED_CONFIGURATION)]
  }
  return [
    join(checkout, GIT_ENTRY),
    join(gitDirectory, COMMON_DIRECTORY_FILE),
    join(gitDirectory, WORKTREE_CONFIGURATION),
  ]
}

/** In a Git directory, the directory of the programs Git runs at its own events. */
const HOOKS_DIRECTORY = "hooks"

/**
 * The paths in the shared Git directory that a main working tree's role neither writes nor makes, whether
 * they exist or not: `commondir`, which would name another directory as the one whose `config` Git reads;
 * `config.worktree`, which Git reads once the repository enables worktree configuration; and `hooks`,
 * whose programs the person's own Git commands run. Seatbelt, which names paths, refuses each of them.
 * Bubblewrap, which binds what exists, holds those that do: one that does not exist when the shell starts
 * can still be made there (the host itself starts no Git under a `commondir` made that way,
 * refuseRedirectedGitDirectory in gitDirectoryGuard.ts). None for a linked role, to whom the whole shared
 * directory is read-only.
 *
 * `worktrees`, the Git directories of the repository's other checkouts, is not among them: a repair commits
 * a task's proof change in that task's own checkout, which writes its Git directory there. So that role can
 * still lead the Git of another checkout elsewhere, by its `.git` file inside the main working tree and by
 * the `commondir` and `config.worktree` of its Git directory.
 */
function sharedGitPathsHeld(confinement: Confinement): string[] {
  if (!bashWritesSharedGit(confinement)) {
    return []
  }
  return [COMMON_DIRECTORY_FILE, WORKTREE_CONFIGURATION, HOOKS_DIRECTORY].map((name) =>
    join(confinement.commonDirectory, name),
  )
}

/** In a Git directory, where Git keeps a checkout's sparse patterns. */
const SPARSE_PATTERNS_PATH = join("info", "sparse-checkout")

/**
 * The paths a linked checkout's role may not write, whether they exist or not: that checkout's own sparse
 * patterns file, `info/sparse-checkout` in its own Git directory, which the host's judgement of a sparse
 * checkout reads and trusts, and which the role's shell could otherwise rewrite (the rest of that directory it
 * writes, as Git must). Seatbelt, which names paths, refuses a write to it whether or not it exists; bubblewrap
 * binds it read-only where it exists, and its parent `info` stays in place beside it (mountWords pins it, when
 * it exists). When the file does not exist no sparse checkout is in force there, and the role cannot put one in
 * force, since the switch is in `config.worktree` (gitConfigurationFiles), so a file the role then creates
 * changes nothing. None for a main working tree's role, whose sparse checkout is the person's own.
 */
function sparsePatternsHeld(confinement: Confinement): string[] {
  if (bashWritesSharedGit(confinement)) {
    return []
  }
  return [join(confinement.gitDirectory, SPARSE_PATTERNS_PATH)]
}

/** Pairs of `(base, relative)` for every Git configuration/hook/sparse path held read-only by the shell. */
function heldGitSubpaths(confinement: Confinement): readonly (readonly [string, string])[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  if (bashWritesSharedGit(confinement)) {
    return [
      [commonDirectory, SHARED_CONFIGURATION],
      [commonDirectory, COMMON_DIRECTORY_FILE],
      [commonDirectory, WORKTREE_CONFIGURATION],
      [commonDirectory, HOOKS_DIRECTORY],
    ]
  }
  return [
    [checkout, GIT_ENTRY],
    [gitDirectory, COMMON_DIRECTORY_FILE],
    [gitDirectory, WORKTREE_CONFIGURATION],
    [gitDirectory, SPARSE_PATTERNS_PATH],
  ]
}

/**
 * The directories above `path` that lie inside one of `roots`, the nearest first. A role that may write
 * such a directory could move it away and build its own tree at the old path, so each mechanism holds
 * them in place above a path it protects (bubblewrap as mount points, Seatbelt by a rule).
 */
function ancestorsInside(path: string, roots: readonly string[]): string[] {
  const parent = dirname(path)
  if (parent === path || !roots.some((root) => inPathTree(parent, root))) {
    return []
  }
  return [parent, ...ancestorsInside(parent, roots)]
}

export type {
  CheckoutOnlyShellScope,
  ConfinedShellScope,
  Confinement,
  ConfinementMask,
  WritableScope,
}
export {
  ancestorsInside,
  bashWritesSharedGit,
  gitConfigurationFiles,
  HOOKS_DIRECTORY,
  heldGitSubpaths,
  NO_WRITABLE_SCOPE,
  sharedGitPathsHeld,
  sparsePatternsHeld,
}
