/**
 * The bubblewrap form of a role's sandboxed shell (Linux): the command lines of the plain and the
 * checkout-only view and of their probes. Every function here is pure text, so the wording is tested on
 * any system; roleConfinement.ts chooses this mechanism or Seatbelt (roleSandboxSeatbelt.ts) by platform.
 */
import { shellQuote } from "./execution.ts"
import { inPathTree } from "./planPaths.ts"
import {
  bashWritesSharedGit,
  type CheckoutOnlyShellScope,
  type ConfinedShellScope,
  type Confinement,
  type ConfinementMask,
  NO_WRITABLE_SCOPE,
  type WritableScope,
} from "./roleConfinementScope.ts"
import { environmentFileOption, environmentFileRedirection } from "./roleShellEnvironment.ts"

/** The bubblewrap words hiding one mask: an empty tmpfs over a directory, /dev/null over a file. */
function maskBinds(mask: ConfinementMask): string[] {
  if (mask.kind === "directory") {
    return ["--tmpfs", mask.path].map(shellQuote)
  }
  return ["--ro-bind", "/dev/null", mask.path].map(shellQuote)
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
 * The binds that re-expose a role's own trees: its checkout writable, the shared Git directory read-only
 * for a linked role and a linked worktree's own Git directory writable.
 */
function roleTreeBinds(confinement: Confinement): string[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  const binds = ["--bind", checkout, checkout]
  // Bound after the checkout. A main working tree's role keeps the shared Git directory writable: through its
  // checkout when the directory lies inside it, else by binding the separate directory itself. A linked role
  // binds it read-only.
  if (!bashWritesSharedGit(confinement)) {
    binds.push("--ro-bind", commonDirectory, commonDirectory)
  } else if (!inPathTree(commonDirectory, checkout)) {
    binds.push("--bind", commonDirectory, commonDirectory)
  }
  // Bound after the shared Git directory, since a linked worktree's own directory lies inside it.
  if (gitDirectory !== commonDirectory) {
    binds.push("--bind", gitDirectory, gitDirectory)
  }
  return binds.map(shellQuote)
}

/**
 * The bubblewrap words of `masks`, split at the role's own trees: a mask holding the checkout or its Git
 * directory is applied before their binds (`before`), so the role still reaches them, and every other
 * mask after them (`after`), so it hides its path even inside a writable tree.
 */
function confinementMaskWords(
  confinement: Confinement,
  masks: readonly ConfinementMask[],
): { before: string[]; after: string[] } {
  const { checkout, gitDirectory } = confinement
  const holdsRoleTree = (mask: ConfinementMask): boolean =>
    inPathTree(checkout, mask.path) || inPathTree(gitDirectory, mask.path)
  return {
    before: masks.filter(holdsRoleTree).flatMap(maskBinds),
    after: masks.filter((mask) => !holdsRoleTree(mask)).flatMap(maskBinds),
  }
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

/** The bubblewrap words of a scope's writable, held and scratch parts, in the order they must be mounted. */
function writableScopeWords(scope: WritableScope): string[] {
  const writable = scope.writable.flatMap((path) => ["--bind", path, path])
  const held = (scope.held ?? []).flatMap((path) => ["--ro-bind", path, path])
  const scratch: string[] = []
  if (scope.scratch !== undefined) {
    scratch.push("--tmpfs", scope.scratch)
  }
  return [...writable, ...held, ...scratch].map(shellQuote)
}

/**
 * `command` rewritten to run under bubblewrap with the whole repository read-only, the role's checkout
 * writable again and the shared Git directory read-only, so no ref, object or config is writable from a
 * linked role. A role whose worktree has its own Git directory may write that directory alone. For a main
 * working tree the shared directory stays writable: through its checkout when it lies inside it, else bound
 * on its own (see bashWritesSharedGit). The `scope` binds back the build directory and toolchains and gives
 * the process temporary directory a private tmpfs; everything else outside the role's trees is read-only.
 * A mask that holds the checkout or its Git directory is applied before their binds, so the role still
 * reaches its own checkout through it; every other mask is applied after the binds, so it hides its path
 * even inside a writable tree. The shell also gets its own process namespace and `/proc`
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
  const { before, after } = confinementMaskWords(confinement, scope.masks ?? [])
  const namespace = PROCESS_NAMESPACE_WORDS.map(shellQuote)
  const words = [
    ...namespace,
    ...repositoryBind,
    ...before,
    ...roleTreeBinds(confinement),
    ...writableScopeWords(scope),
    ...after,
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
  const { before, after } = confinementMaskWords(confinement, scope.masks ?? [])
  const all = [
    ...words,
    ...before,
    ...roleTreeBinds(confinement),
    ...writableScopeWords(scope),
    ...after,
  ].join(" ")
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
