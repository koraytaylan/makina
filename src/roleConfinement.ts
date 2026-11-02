/**
 * Confines a factory role's writes to its own checkout: the rest of the
 * repository (its main working tree, its other worktrees, its factory state
 * and every other ref and object in the shared Git directory) is read-only to
 * the role. A role that wrote outside its checkout once copied amended plan
 * records into the user's main working tree, which the next run then refused.
 */
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { canonicalPath, lstatIfPresent } from "./fsPath.ts"
import { commonDirectoryAndOwner, gitOk } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { inPathTree } from "./planPaths.ts"
import { runShell } from "./runShell.ts"
import type { PermissionRule } from "./types.ts"

/** Bound on the one-time probe of whether the host can sandbox role shells. */
const SANDBOX_PROBE_TIMEOUT_MS = 10_000

/**
 * Directories, besides the user's home, a checkout-only role's shell sees empty: every per-user or
 * scratch tree, and the repository's main working tree when the role works in a linked checkout. The
 * role's own trees and `writable` build directories are bound back over them; system directories stay.
 */
const PRIVATE_ROOTS: readonly string[] = [
  "/home",
  "/root",
  "/tmp",
  "/var/tmp",
  "/mnt",
  "/media",
  "/srv",
  "/run/user",
]

/** Characters that start the dynamic part of a glob pattern. */
const GLOB_SPECIAL = /[*?[{]/u

/** The bubblewrap words hiding one mask: an empty tmpfs over a directory, /dev/null over a file. */
function maskBinds(mask: ConfinementMask): string[] {
  if (mask.kind === "directory") {
    return ["--tmpfs", mask.path].map(shellQuote)
  }
  return ["--ro-bind", "/dev/null", mask.path].map(shellQuote)
}

/**
 * The binds that re-expose a role's own trees: its checkout writable, the shared Git directory read-only
 * for a linked role and a linked worktree's own Git directory writable.
 */
function roleTreeBinds(confinement: Confinement): string[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  const binds = ["--bind", checkout, checkout]
  // Bound after the checkout, since a main working tree's checkout contains the shared Git directory, which a
  // main working tree's role keeps writable through that checkout, so it is bound read-only only for a linked role.
  if (!bashWritesSharedGit(confinement)) {
    binds.push("--ro-bind", commonDirectory, commonDirectory)
  }
  // Bound after the shared Git directory, since a linked worktree's own directory lies inside it.
  if (gitDirectory !== commonDirectory) {
    binds.push("--bind", gitDirectory, gitDirectory)
  }
  return binds.map(shellQuote)
}

/** `value` as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", () => `'\\''`)}'`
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
   * The shared Git directory every worktree of the repository reports (`--git-common-dir`), read-only even
   * where the checkout is writable. It is the main working tree's own `.git`, or wherever a separate
   * Git directory keeps it.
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
 * The named rule for the shared Git directory of a main working tree's role. Its checkout is the repository
 * itself, so Bash reaches that directory through the checkout's writable bind, and `git commit` and ref updates
 * work for the repair architect that commits there. The file tools still refuse every path inside it
 * (sharedGitRefusal), so only Git writes it. A linked role's shared directory lies outside its checkout and
 * stays read-only to Bash.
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
  return `refused: ${path} is outside your checkout ${confinement.checkout}; a factory role writes only inside its own checkout, and the rest of the repository is read-only to it`
}

/** The refusal a confined role receives for an edit inside the shared Git directory, which only Git writes. */
export function sharedGitRefusal(path: string, confinement: Confinement): string {
  return `refused: ${path} is inside the shared Git directory ${confinement.commonDirectory}, which edit and write tools never change`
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
 * `command` rewritten to run under bubblewrap with the repository bound
 * read-only, the role's checkout writable again and the shared Git directory
 * read-only, so no ref, object or config is writable from a linked role. A role
 * whose worktree has its own Git directory may write that directory alone. For
 * a main working tree the shared directory is inside its checkout and so stays
 * writable through it (see bashWritesSharedGit). Everything outside the
 * repository keeps its normal access. A mask that holds the checkout or its Git
 * directory is applied before their binds, so the role still reaches its own
 * checkout through it; every other mask is applied after the binds, so it hides
 * its path even inside a writable tree.
 */
export function confinedCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  masks: readonly ConfinementMask[] = [],
): string {
  const { checkout, repository, gitDirectory } = confinement
  const holdsRoleTree = (mask: ConfinementMask): boolean =>
    inPathTree(checkout, mask.path) || inPathTree(gitDirectory, mask.path)
  const repositoryBind = ["--ro-bind", repository, repository].map(shellQuote)
  const ancestorHides = masks.filter(holdsRoleTree).flatMap(maskBinds)
  const hides = masks.filter((mask) => !holdsRoleTree(mask)).flatMap(maskBinds)
  const words = [...repositoryBind, ...ancestorHides, ...roleTreeBinds(confinement), ...hides].join(
    " ",
  )
  return `exec bwrap --dev-bind / / ${words} --die-with-parent -- ${shellQuote(shell)} -c ${shellQuote(command)}`
}

/**
 * The rule that confines a role's file tools and shell to its own checkout: nothing outside it (another
 * checkout, the repository's main working tree, the plugin's code, the host's state, the user's home) is
 * read, searched or written. It is the host vocabulary's `external_directory` action, which OpenCode
 * enforces natively and both adapters enforce again on every file-tool path and in the sandboxed shell.
 */
export const CHECKOUT_ONLY_RULE: PermissionRule = {
  action: "external_directory",
  resource: "*",
  effect: "deny",
}

/** Whether `rules` confine the role to its checkout: the last blanket `external_directory` rule denies. */
export function confinesToCheckout(rules: readonly PermissionRule[]): boolean {
  const last = rules.findLast(
    (rule) => rule.action === CHECKOUT_ONLY_RULE.action && rule.resource === "*",
  )
  return last?.effect === "deny"
}

/**
 * The refusal for a checkout-only role's file-tool `path` (resolved against `cwd`, links followed), or
 * undefined when it lies inside the role's checkout or one of the host's `allowed` trees.
 */
export async function checkoutOnlyRefusal(
  path: string,
  cwd: string,
  confinement: Confinement,
  allowed: readonly string[] = [],
): Promise<string | undefined> {
  const target = await canonicalPath(resolve(cwd, path))
  if ([confinement.checkout, ...allowed].some((root) => inPathTree(target, root))) {
    return undefined
  }
  return outsideCheckoutRefusal(path, confinement)
}

/** The refusal a checkout-only role receives for a path outside its checkout. */
export function outsideCheckoutRefusal(path: string, confinement: Confinement): string {
  return `refused: ${path} is outside your checkout ${confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`
}

/**
 * The directory a glob `pattern` can match nothing outside of: its text before the first special
 * character, cut back to the last separator. A pattern with no static directory searches its base.
 */
export function globStaticDirectory(pattern: string): string {
  const special = pattern.search(GLOB_SPECIAL)
  let literal = pattern
  if (special !== -1) {
    literal = pattern.slice(0, special)
  }
  return literal.slice(0, literal.lastIndexOf("/") + 1) || "."
}

/** The private roots that exist at their canonical location, an enclosed one dropped for its encloser. */
export async function checkoutOnlyHiddenRoots(confinement: Confinement): Promise<string[]> {
  const candidates = [homedir(), ...PRIVATE_ROOTS]
  if (confinement.repository !== confinement.checkout) {
    candidates.push(confinement.repository)
  }
  const found = await Promise.all(
    candidates.map(async (raw) => {
      const path = await canonicalPath(raw)
      return { path, stats: await lstatIfPresent(path) }
    }),
  )
  const roots = [
    ...new Set(found.filter(({ stats }) => stats?.isDirectory()).map(({ path }) => path)),
  ]
  return roots.filter((root) => !roots.some((other) => other !== root && inPathTree(root, other)))
}

/**
 * `command` rewritten for a checkout-only role: bubblewrap shows the system read-write as before but
 * hides every root in `hidden` behind an empty tmpfs, then binds back the role's own trees and the
 * `writable` build directories, and gives the shell its own process namespace and `/proc`, so no
 * other process's files are reachable through `/proc/<pid>/root` or `cwd` either.
 */
export function checkoutOnlyCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: { hidden: readonly string[]; writable: readonly string[] },
): string {
  const words = [
    "--unshare-pid",
    "--proc",
    "/proc",
    ...scope.hidden.flatMap((root) => ["--tmpfs", root]),
  ].map(shellQuote)
  const builds = scope.writable.flatMap((path) => ["--bind", path, path]).map(shellQuote)
  const all = [...words, ...roleTreeBinds(confinement), ...builds].join(" ")
  return `exec bwrap --dev-bind / / ${all} --die-with-parent -- ${shellQuote(shell)} -c ${shellQuote(command)}`
}

/** The build directory a role's execution variables name, which a checkout-only shell keeps writable. */
export function roleBuildDirectories(
  variables: Readonly<Record<string, string | undefined>>,
): string[] {
  const scratch = variables.TMPDIR
  if (scratch === undefined || scratch === "") {
    return []
  }
  return [dirname(scratch)]
}

/**
 * Whether this host can sandbox role shells with bubblewrap, probed once per
 * process: some hosts lack it or forbid the user namespaces it needs.
 */
export function sandboxAvailable(checkout: string): Promise<boolean> {
  const state = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  state.probe ??= runShell(
    checkout,
    "bwrap --dev-bind / / --ro-bind / / -- /bin/true",
    undefined,
    SANDBOX_PROBE_TIMEOUT_MS,
  ).then((result) => result.code === 0)
  return state.probe
}

/** Process-wide registry key of the memoized checkout-only sandbox probe. */
export const CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY = "role-checkout-only-sandbox"

/**
 * Whether this host can run a checkout-only role's shell (see checkoutOnlyCommand), probed once per
 * process: it needs a process namespace and a tmpfs on top of the plain sandbox. Without one a
 * checkout-only role runs no raw shell, since nothing would keep its reads inside its checkout.
 */
export function checkoutOnlySandboxAvailable(checkout: string): Promise<boolean> {
  const state = reloadSafeRegistry<SandboxProbe>(CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY, () => ({}))
  state.probe ??= runShell(
    checkout,
    "bwrap --dev-bind / / --unshare-pid --proc /proc --tmpfs /tmp --die-with-parent -- /bin/true",
    undefined,
    SANDBOX_PROBE_TIMEOUT_MS,
  ).then((result) => result.code === 0)
  return state.probe
}

/** Why a checkout-only role runs no raw shell on a host that cannot sandbox it. */
export const CHECKOUT_ONLY_SHELL_REFUSAL =
  "refused: this host cannot sandbox a checkout-only role's shell (bubblewrap with a process namespace), so this role runs checks through makina_verify instead"
