/**
 * Confines a factory role's writes to its own checkout: the rest of the
 * repository (its main working tree, its other worktrees and its factory state)
 * is read-only to the role. The shared Git directory is read-only to every
 * role's file tools and to a linked role's shell; a main working tree's role
 * writes it only from its shell (bashWritesSharedGit), and only Git does. A role that wrote outside its checkout once copied amended
 * plan records into the user's main working tree, which the next run then
 * refused. A checkout-only role is confined further (see roleCheckoutOnly.ts).
 */
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { shellQuote } from "./execution.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { gitOk } from "./git.ts"
import { commonDirectoryAndOwner } from "./gitRepository.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { inPathTree } from "./planPaths.ts"
import { environmentFileOption, environmentFileRedirection } from "./roleShellEnvironment.ts"
import { runShell } from "./runShell.ts"

/** The per-user runtime root: each user's runtime directory, with its GnuPG agent socket directory, lies under it. */
const USER_RUNTIME_ROOT = "/run/user"

/** The bubblewrap words hiding one mask: an empty tmpfs over a directory, /dev/null over a file. */
function maskBinds(mask: ConfinementMask): string[] {
  if (mask.kind === "directory") {
    return ["--tmpfs", mask.path].map(shellQuote)
  }
  return ["--ro-bind", "/dev/null", mask.path].map(shellQuote)
}

/** Bound on the one-time probe of whether the host can sandbox role shells. */
const SANDBOX_PROBE_TIMEOUT_MS = 10_000
/** Bound on the runner diagnostic quoted when a sandbox probe does not run to its own exit. */
const SANDBOX_PROBE_DIAGNOSTIC_CHARACTERS = 400

/** A probe the host or a signal ended, or that never started: its outcome is unknown, not an answer. */
class UnknownSandboxProbeError extends Error {}

/** The errno codes with which the host fails to start a probe (its build directory or checkout unusable). */
const PROBE_START_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ENOTDIR",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
])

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
export function confinedCommand(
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
 * What a checkout-only shell hides and keeps readable: `hidden` roots behind a tmpfs and `readable` paths
 * bound read-only. Its writable, held and scratch parts are a WritableScope, and `masks` are the protected
 * state the shell must not reach.
 */
export interface CheckoutOnlyShellScope extends ConfinedShellScope {
  hidden: readonly string[]
  readable?: readonly string[]
}

/**
 * `command` rewritten for a checkout-only role: bubblewrap shows the system read-only, hides every root in
 * `hidden` behind an empty tmpfs, then binds back the role's own trees and the `scope`'s writable build
 * directories and toolchains, applies the protected-state `masks` as confinedCommand does, and gives the
 * shell its own process namespace and `/proc`.
 */
export function checkoutOnlyCommand(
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
 * Runs `command` from `checkout` as one fresh probe and reads whether it exits 0. A probe that runs to its own
 * exit and exits non-zero (bubblewrap missing or forbidden) answers false. A probe the host or a signal ended
 * (a timeout, an overflow, a kill) or that never started says nothing about the host: it rejects with
 * {@link UnknownSandboxProbeError}, so a caller never reads an unknown outcome as a host without the sandbox.
 */
export function runSandboxProbe(checkout: string, command: string): Promise<boolean> {
  return runShell(checkout, command, undefined, SANDBOX_PROBE_TIMEOUT_MS).then(
    (result) => {
      if (result.terminated === true) {
        throw new UnknownSandboxProbeError(
          `the sandbox probe in ${checkout} did not run to its own exit, so this host's sandbox support is unknown: ${excerpt(result.output, SANDBOX_PROBE_DIAGNOSTIC_CHARACTERS)}`,
        )
      }
      return result.code === 0
    },
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code
      if (typeof code === "string" && PROBE_START_FAILURE_CODES.has(code)) {
        throw new UnknownSandboxProbeError(
          `the sandbox probe in ${checkout} could not start, so this host's sandbox support is unknown: ${errorMessage(error)}`,
        )
      }
      throw error
    },
  )
}

/**
 * Whether bubblewrap runs `command` from `checkout`, memoized once per process under `key` in the
 * process-wide registry. A probe that runs to its own exit and exits non-zero (bubblewrap missing or
 * forbidden) is a host without that sandbox. A probe the host or a signal ended (a timeout, an overflow, a
 * kill) or that never started says nothing about the host: it rejects with {@link UnknownSandboxProbeError},
 * the rejection is not memoized, and the next call probes again. A caller therefore never reads an unknown
 * outcome as a host without the sandbox. Each call of {@link runSandboxProbe} is a fresh probe.
 */
export function probeSandbox(checkout: string, key: string, command: string): Promise<boolean> {
  const state = reloadSafeRegistry<SandboxProbe>(key, () => ({}))
  state.probe ??= runSandboxProbe(checkout, command)
  return state.probe.catch((error: unknown) => {
    state.probe = undefined
    throw error
  })
}

/**
 * The bubblewrap command that probes one sandbox view: the filesystem bound writable, then the `words` that
 * shape the view, then {@link PROBE_PROGRAM}. Every probe is built here, so the prefix is spelled once.
 */
export function sandboxProbeCommand(words: readonly string[]): string {
  return `${BWRAP_PREFIX} ${words.join(" ")} -- ${PROBE_PROGRAM}`
}

/**
 * The probe of the plain role sandbox: the view {@link confinedCommand} gives a role's shell, with its own process
 * namespace, `/proc` and the `extra` words it needs, so a host that can build the namespace but not the mount fails here.
 */
export function plainSandboxProbeCommand(extra: readonly string[] = []): string {
  return sandboxProbeCommand([...PROCESS_NAMESPACE_WORDS, ...extra])
}

/**
 * Whether this host can sandbox role shells with bubblewrap, probed once per
 * process: some hosts lack it or forbid the user namespaces it needs. A probe whose outcome is unknown
 * rejects instead (see {@link probeSandbox}).
 */
export function sandboxAvailable(checkout: string): Promise<boolean> {
  return probeSandbox(checkout, SANDBOX_REGISTRY_KEY, plainSandboxProbeCommand())
}

export { BWRAP_PREFIX, PROCESS_NAMESPACE_WORDS, USER_RUNTIME_ROOT }

/**
 * The role's own trees the shell binds writable (roleTreeBinds): its checkout, the shared Git directory when a main
 * working tree's role writes it, and a linked worktree's own Git directory. A linked role's shared directory is
 * bound read-only, so it is not listed.
 */
export function ownWritableTrees(confinement: Confinement): string[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  return [
    checkout,
    ...[commonDirectory].filter(() => bashWritesSharedGit(confinement)),
    ...[gitDirectory].filter((directory) => directory !== commonDirectory),
  ]
}

/** Process-wide registry key of the memoized sandbox probe. */
export const SANDBOX_REGISTRY_KEY = "role-sandbox"

/** The memoized answer to whether role shells can be sandboxed. */
export interface SandboxProbe {
  probe?: Promise<boolean>
}

/** Where a role may write: its own checkout and worktree Git directory within the read-only repository. */
export interface Confinement {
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

/** Resolve the confinement of a role working in `checkout`. */
export async function roleConfinement(checkout: string): Promise<Confinement> {
  const [resolved, gitDirectory, { common, owner }] = await Promise.all([
    realpath(checkout),
    gitOk(checkout, ["rev-parse", "--absolute-git-dir"]).then((output) => realpath(output.trim())),
    commonDirectoryAndOwner(checkout),
  ])
  const [repository, commonDirectory] = await Promise.all([realpath(owner), realpath(common)])
  return { checkout: resolved, repository, gitDirectory, commonDirectory }
}

/**
 * The named rule for the shared Git directory of a main working tree's role: Bash may write it, so `git commit`
 * and ref updates work for the repair architect that commits there. It is bound writable through the checkout
 * when it lies inside it, and by its own bind when a separate Git directory lies outside it (roleTreeBinds).
 * The file tools still refuse every path inside it (sharedGitRefusal), so only Git writes it. A linked role's
 * shared directory stays read-only to Bash.
 */
export function bashWritesSharedGit(confinement: Confinement): boolean {
  return confinement.gitDirectory === confinement.commonDirectory
}

/**
 * The refusal a file-tool write to `path`, resolved against `cwd`, gets under `confinement`, or undefined when
 * the write may proceed. The shared Git directory is refused wherever it lies, even outside the repository when
 * it is separate; otherwise a path outside the repository or inside the role's checkout is allowed.
 */
export async function confinedWriteRefusal(
  path: string,
  cwd: string,
  confinement: Confinement,
): Promise<string | undefined> {
  const target = await canonicalPath(resolve(cwd, path))
  if (inPathTree(target, confinement.commonDirectory)) {
    return sharedGitRefusal(path, confinement)
  }
  if (inPathTree(target, confinement.checkout) || !inPathTree(target, confinement.repository)) {
    return undefined
  }
  return confinementRefusal(path, confinement)
}

/** The refusal a confined role receives for a write outside its checkout. */
export function confinementRefusal(path: string, confinement: Confinement): string {
  return refusalOf(
    `${path} is outside your checkout ${confinement.checkout}; a factory role writes only inside its own checkout, and the rest of the repository is read-only to it`,
  )
}

/** The refusal a confined role receives for an edit inside the shared Git directory, which only Git writes. */
export function sharedGitRefusal(path: string, confinement: Confinement): string {
  return refusalOf(
    `${path} is inside the shared Git directory ${confinement.commonDirectory}, which edit and write tools never change`,
  )
}

/**
 * A path the sandboxed shell must not see: a directory is hidden behind an empty tmpfs, a file
 * behind /dev/null. Both must exist when the command runs.
 */
export interface ConfinementMask {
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
export interface WritableScope {
  writable: readonly string[]
  held?: readonly string[]
  scratch?: string
}

/** A sandboxed shell's scope: what it may write, the `masks` it must not reach, and the file replacing its environment. */
export interface ConfinedShellScope extends WritableScope {
  masks?: readonly ConfinementMask[]
  environmentFile?: string
}

/** The scope of a sandboxed shell that may write nothing but its role's own trees. */
export const NO_WRITABLE_SCOPE: ConfinedShellScope = { writable: [] }
