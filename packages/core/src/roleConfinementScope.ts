/**
 * What a role's sandboxed shell is confined to, as both sandbox mechanisms read it: the role's own trees
 * (its confinement), what it may write beyond them, what it must not reach and what a checkout-only shell
 * hides. Bubblewrap (roleSandboxBubblewrap.ts) and Seatbelt (roleSandboxSeatbelt.ts) build their views
 * from these shapes alone.
 */
import { dirname } from "node:path"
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
 * and ref updates work for the repair architect that commits there. It is bound writable through the checkout
 * when it lies inside it, and by its own bind when a separate Git directory lies outside it (roleTreeBinds).
 * The file tools still refuse every path inside it (sharedGitRefusal), so only Git writes it. A linked role's
 * shared directory stays read-only to Bash.
 */
function bashWritesSharedGit(confinement: Confinement): boolean {
  return confinement.gitDirectory === confinement.commonDirectory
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
export { ancestorsInside, bashWritesSharedGit, NO_WRITABLE_SCOPE }
