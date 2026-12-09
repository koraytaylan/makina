/**
 * The bubblewrap form of a role's sandboxed shell (Linux): the command lines of the plain and the
 * checkout-only view and of their probes. Every function here is pure text, so the wording is tested on
 * any system; roleConfinement.ts chooses this mechanism or Seatbelt (roleSandboxSeatbelt.ts) by platform.
 */
import { join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { shellQuote } from "./execution.ts"
import { HOST_CONFIGURATION_NAMES } from "./hostConfigurationPaths.ts"
import { inPathTree } from "./planPaths.ts"
import {
  ancestorsInside,
  bashWritesSharedGit,
  type CheckoutOnlyShellScope,
  type ConfinedShellScope,
  type Confinement,
  type ConfinementMask,
  gitConfigurationFiles,
  NO_WRITABLE_SCOPE,
  sharedGitPathsHeld,
  sparsePatternsHeld,
  type WritableScope,
} from "./roleConfinementScope.ts"
import { environmentFileOption, environmentFileRedirection } from "./roleShellEnvironment.ts"

/**
 * One mount of a view, in the order bubblewrap applies them: `writable` shows a host tree the role may
 * write, `protected` covers a path it must not write or see, and `private` is a tmpfs of its own.
 */
interface ViewMount {
  readonly path: string
  readonly kind: "private" | "protected" | "writable"
  readonly words: readonly string[]
  /** Whether the path may not exist, so a directory pinned only for it may not either. */
  readonly optional?: boolean
}

/** A host tree bound back writable. */
function writableMount(path: string): ViewMount {
  return { path, kind: "writable", words: ["--bind", path, path] }
}

/** A path bound read-only again. */
function readOnlyMount(path: string): ViewMount {
  return { path, kind: "protected", words: ["--ro-bind", path, path] }
}

/** A path bound read-only again when it exists; one that does not is left as it is, since bubblewrap binds only what exists. */
function readOnlyWherePresentMount(path: string): ViewMount {
  return { path, kind: "protected", words: ["--ro-bind-try", path, path], optional: true }
}

/** The mount hiding one mask: an empty tmpfs over a directory, /dev/null over a file. */
function maskMount(mask: ConfinementMask): ViewMount {
  if (mask.kind === "directory") {
    return { path: mask.path, kind: "protected", words: ["--tmpfs", mask.path] }
  }
  return { path: mask.path, kind: "protected", words: ["--ro-bind", "/dev/null", mask.path] }
}

/** A directory pinned in place only when it exists, for the path of an optional mount that may not. */
function pinnedWherePresentMount(path: string): ViewMount {
  return { path, kind: "writable", words: ["--bind-try", path, path] }
}

/** The index of the last writable mount of `mounts` that holds `path`, or -1. */
function lastHolder(mounts: readonly ViewMount[], path: string): number {
  return mounts.findLastIndex((mount) => mount.kind === "writable" && inPathTree(path, mount.path))
}

/**
 * `mounts` with every directory that lies inside a writable tree, above a protected path, bound onto
 * itself. Such a directory is then a mount point, which the role can neither rename nor remove: without
 * it the role could move the directory away and build its own tree at the old path, where the host would
 * read the role's files in place of the protected ones. Each pin follows the last writable bind that holds
 * it, since a later bind of a tree covers the mounts inside it, and so precedes the protected mount below
 * it. Renames and hard links across a pinned directory fail as across any mount. A directory pinned only for
 * optional mounts (those bound where present) is itself pinned only where it exists, since bubblewrap
 * refuses a bind whose source does not.
 */
function withPinnedDirectories(mounts: readonly ViewMount[]): ViewMount[] {
  const writable = mounts.filter((mount) => mount.kind === "writable").map((mount) => mount.path)
  const mounted = new Set(mounts.map((mount) => mount.path))
  const guarded = mounts.filter((mount) => mount.kind === "protected")
  const pinsOf = (some: readonly ViewMount[]) =>
    new Set(some.flatMap((mount) => ancestorsInside(mount.path, writable)))
  const required = pinsOf(guarded.filter((mount) => mount.optional !== true))
  const pins = [...new Set([...required, ...pinsOf(guarded)])]
    .filter((path) => !mounted.has(path))
    .sort(compareCodeUnits)
  const pin = (path: string): ViewMount => {
    if (required.has(path)) {
      return writableMount(path)
    }
    return pinnedWherePresentMount(path)
  }
  return mounts.flatMap((mount, index) => [
    mount,
    ...pins.filter((path) => lastHolder(mounts, path) === index).map(pin),
  ])
}

/** The quoted bubblewrap words of `mounts`, with the directories above their protected paths pinned. */
function mountWords(mounts: readonly ViewMount[]): string[] {
  return withPinnedDirectories(mounts).flatMap((mount) => mount.words.map(shellQuote))
}

/** The program a sandbox probe runs inside the view it names: it exits 0 when bubblewrap can make that view. */
const PROBE_PROGRAM = "/bin/true"

/**
 * The bubblewrap words every role sandbox starts with: the whole filesystem bound read-only, with a fresh
 * `/dev` so the device nodes stay writable, then each view's words. A view binds back only the trees it
 * writes (its checkout, Git directories, build directory and declared toolchains), so nothing else is writable.
 */
const BWRAP_PREFIX = "bwrap --ro-bind / / --dev /dev"

/** The bubblewrap words giving a shell its own process namespace and `/proc`, which only its own processes show. */
const PROCESS_NAMESPACE_WORDS: readonly string[] = ["--unshare-pid", "--proc", "/proc"]

/**
 * The mounts that re-expose a role's own trees: its checkout writable, the shared Git directory read-only
 * for a linked role and a linked worktree's own Git directory writable.
 */
function roleTreeMounts(confinement: Confinement): ViewMount[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  const mounts = [writableMount(checkout)]
  // Bound after the checkout. A main working tree's role keeps the shared Git directory writable: through its
  // checkout when the directory lies inside it, else by binding the separate directory itself. A linked role
  // binds it read-only.
  if (!bashWritesSharedGit(confinement)) {
    mounts.push(readOnlyMount(commonDirectory))
  } else if (!inPathTree(commonDirectory, checkout)) {
    mounts.push(writableMount(commonDirectory))
  }
  // Bound after the shared Git directory, since a linked worktree's own directory lies inside it.
  if (gitDirectory !== commonDirectory) {
    mounts.push(writableMount(gitDirectory))
  }
  return mounts
}

/**
 * The mounts of `masks`, split at the role's own trees: a mask holding the checkout or its Git
 * directory is applied before their binds (`before`), so the role still reaches them, and every other
 * mask after them (`after`), so it hides its path even inside a writable tree.
 */
function confinementMaskMounts(
  confinement: Confinement,
  masks: readonly ConfinementMask[],
): { before: ViewMount[]; after: ViewMount[] } {
  const { checkout, gitDirectory } = confinement
  const holdsRoleTree = (mask: ConfinementMask): boolean =>
    inPathTree(checkout, mask.path) || inPathTree(gitDirectory, mask.path)
  return {
    before: masks.filter(holdsRoleTree).map(maskMount),
    after: masks.filter((mask) => !holdsRoleTree(mask)).map(maskMount),
  }
}

/**
 * The names of host configuration (hostConfigurationPaths.ts) at the root of the checkout, read-only wherever
 * they exist: the role can neither change, remove, move nor add to one. Bubblewrap binds only what exists, so a
 * name absent at the root when the shell starts can still be made there, and nothing below the root is held:
 * a host looks a name up in the directory a session is located in and the directories above it, never below,
 * and the host judges a task's changed paths, at any depth, before they land.
 */
function hostConfigurationMounts(confinement: Confinement): ViewMount[] {
  return HOST_CONFIGURATION_NAMES.map((name) =>
    readOnlyWherePresentMount(join(confinement.checkout, name)),
  )
}

/**
 * The mounts of a role's view in the order they must be applied: the masks that hold its own trees, those
 * trees, the scope's writable, held and scratch parts, every other mask, then the files that decide the
 * checkout's Git configuration (gitConfigurationFiles) and, for a main working tree's role, what else of
 * the shared Git directory it does not write (sharedGitPathsHeld), and last the host configuration at the
 * checkout's root (hostConfigurationMounts), read-only after every bind that could hold them.
 */
function roleViewMounts(confinement: Confinement, scope: ConfinedShellScope): ViewMount[] {
  const { before, after } = confinementMaskMounts(confinement, scope.masks ?? [])
  return [
    ...before,
    ...roleTreeMounts(confinement),
    ...writableScopeMounts(scope),
    ...after,
    ...gitConfigurationFiles(confinement).map(readOnlyMount),
    ...sharedGitPathsHeld(confinement).map(readOnlyWherePresentMount),
    ...sparsePatternsHeld(confinement).map(readOnlyWherePresentMount),
    ...hostConfigurationMounts(confinement),
  ]
}

/**
 * `command` run by `shell` in the sandbox view `view` (its bubblewrap words), which dies with the shell that
 * starts it. Bubblewrap is never `exec`ed: `--die-with-parent` is a parent-death signal, which fires when the
 * thread that forked bubblewrap exits, and a host that forks from short-lived threads (OpenCode running parallel
 * tool calls) would SIGKILL a sandbox mid-command, leaving a Git `index.lock` behind. The trailing `exit` keeps
 * the invoking shell bubblewrap's parent and passes its status on.
 */
function sandboxedShell(view: string, shell: string, command: string, file: string | undefined) {
  return `${BWRAP_PREFIX} ${view}${environmentFileOption(file)} --die-with-parent -- ${shellQuote(shell)} -c ${shellQuote(command)}${environmentFileRedirection(file)}; exit $?`
}

/** The mounts of a scope's writable, held and scratch parts, in the order they must be mounted. */
function writableScopeMounts(scope: WritableScope): ViewMount[] {
  const scratch: ViewMount[] = []
  if (scope.scratch !== undefined) {
    scratch.push({ path: scope.scratch, kind: "private", words: ["--tmpfs", scope.scratch] })
  }
  return [
    ...scope.writable.map(writableMount),
    ...(scope.held ?? []).map(readOnlyMount),
    ...scratch,
  ]
}

/**
 * `command` rewritten to run under bubblewrap with the whole repository read-only, the role's checkout
 * writable again and the shared Git directory read-only, so no ref, object or config is writable from a
 * linked role. A role whose worktree has its own Git directory may write that directory alone. For a main
 * working tree the shared directory stays writable: through its checkout when it lies inside it, else bound
 * on its own (see bashWritesSharedGit). The files that decide the checkout's Git configuration are bound
 * read-only last and must exist (gitConfigurationFiles); what else of the shared directory a main working
 * tree's role does not write is bound read-only where it exists (sharedGitPathsHeld). The `scope` binds back the build directory and toolchains and gives
 * the process temporary directory a private tmpfs; everything else outside the role's trees is read-only.
 * A mask that holds the checkout or its Git directory is applied before their binds, so the role still
 * reaches its own checkout through it; every other mask is applied after the binds, so it hides its path
 * even inside a writable tree, and the directories above it inside that tree are held in place
 * (withPinnedDirectories). The shell also gets its own process namespace and `/proc`
 * (PROCESS_NAMESPACE_WORDS), so no process outside it is visible, and its memory, environment and
 * descriptors cannot be read.
 */
function bubblewrapConfinedCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: ConfinedShellScope = NO_WRITABLE_SCOPE,
): string {
  const { repository } = confinement
  const repositoryBind = ["--ro-bind", repository, repository].map(shellQuote)
  const namespace = PROCESS_NAMESPACE_WORDS.map(shellQuote)
  const words = [
    ...namespace,
    ...repositoryBind,
    ...mountWords(roleViewMounts(confinement, scope)),
  ].join(" ")
  return sandboxedShell(words, shell, command, scope.environmentFile)
}

/**
 * `command` rewritten for a checkout-only role: bubblewrap shows the system read-only, hides every root in
 * `hidden` behind an empty tmpfs, then binds back the role's own trees and the `scope`'s writable build
 * directories and toolchains, applies the protected-state `masks` as bubblewrapConfinedCommand does, and gives
 * the shell its own process namespace and `/proc`.
 */
function bubblewrapCheckoutOnlyCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: CheckoutOnlyShellScope,
): string {
  const words = [
    ...PROCESS_NAMESPACE_WORDS,
    ...scope.hidden.flatMap((root) => ["--tmpfs", root]),
    ...(scope.readable ?? []).flatMap((path) => ["--ro-bind", path, path]),
  ].map(shellQuote)
  const all = [...words, ...mountWords(roleViewMounts(confinement, scope))].join(" ")
  return sandboxedShell(all, shell, command, scope.environmentFile)
}

/**
 * The bubblewrap command that probes one sandbox view: the filesystem bound writable, then the `words` that
 * shape the view, then {@link PROBE_PROGRAM}. Every probe is built here, so the prefix is spelled once.
 */
function sandboxProbeCommand(words: readonly string[]): string {
  return `${BWRAP_PREFIX} ${words.join(" ")} -- ${PROBE_PROGRAM}`
}

/**
 * The probe of the plain role sandbox: the view {@link bubblewrapConfinedCommand} gives a role's shell, with its own
 * process namespace, `/proc` and the `extra` words it needs, so a host that can build the namespace but not the mount fails here.
 */
function plainSandboxProbeCommand(extra: readonly string[] = []): string {
  return sandboxProbeCommand([...PROCESS_NAMESPACE_WORDS, ...extra])
}

export {
  BWRAP_PREFIX,
  bubblewrapCheckoutOnlyCommand,
  bubblewrapConfinedCommand,
  PROCESS_NAMESPACE_WORDS,
  plainSandboxProbeCommand,
  sandboxProbeCommand,
}
