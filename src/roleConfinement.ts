/**
 * Confines a factory role's writes to its own checkout: the rest of the
 * repository (its main working tree, its other worktrees, its factory state
 * and every other ref and object in the shared Git directory) is read-only to
 * the role. A role that wrote outside its checkout once copied amended plan
 * records into the user's main working tree, which the next run then refused.
 */
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { canonicalPath } from "./fsPath.ts"
import { gitOk, owningCheckoutRoot } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { inPathTree } from "./planPaths.ts"
import { runShell } from "./runShell.ts"

/** Bound on the one-time probe of whether the host can sandbox role shells. */
const SANDBOX_PROBE_TIMEOUT_MS = 10_000

/** The bubblewrap words hiding one mask: an empty tmpfs over a directory, /dev/null over a file. */
function maskBinds(mask: ConfinementMask): string[] {
  if (mask.kind === "directory") {
    return ["--tmpfs", mask.path].map(shellQuote)
  }
  return ["--ro-bind", "/dev/null", mask.path].map(shellQuote)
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

/** Where a role may write: its own checkout and Git directory within the read-only repository. */
export interface Confinement {
  /** The role's checkout, the one part of the repository it may write. */
  checkout: string
  /** The repository's main working tree, holding every other checkout and its factory state. */
  repository: string
  /** The role checkout's own Git directory, which Git updates for that checkout's index. */
  gitDirectory: string
}

/** Resolve the confinement of a role working in `checkout`. */
export async function roleConfinement(checkout: string): Promise<Confinement> {
  const [resolved, repository, gitDirectory] = await Promise.all([
    realpath(checkout),
    owningCheckoutRoot(checkout).then((root) => realpath(root)),
    gitOk(checkout, ["rev-parse", "--absolute-git-dir"]).then((output) => realpath(output.trim())),
  ])
  return { checkout: resolved, repository, gitDirectory }
}

/**
 * Whether a role confined to `confinement` may write `path`, resolved against
 * `cwd`: anywhere outside the repository, or inside its own checkout.
 */
export async function confinedWriteAllowed(
  path: string,
  cwd: string,
  confinement: Confinement,
): Promise<boolean> {
  const target = await canonicalPath(resolve(cwd, path))
  return inPathTree(target, confinement.checkout) || !inPathTree(target, confinement.repository)
}

/** The refusal a confined role receives for a write outside its checkout. */
export function confinementRefusal(path: string, confinement: Confinement): string {
  return `refused: ${path} is outside your checkout ${confinement.checkout}; a factory role writes only inside its own checkout, and the rest of the repository is read-only to it`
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
 * read-only and only the role's checkout and Git directory writable again;
 * everything outside the repository keeps its normal access. A mask that holds
 * the checkout or its Git directory is applied before their binds, so the role
 * still reaches its own checkout through it; every other mask is applied after
 * the binds, so it hides its path even inside a writable tree.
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
  const roleBinds = [
    ["--bind", checkout, checkout],
    ["--bind", gitDirectory, gitDirectory],
  ].flatMap((bind) => bind.map(shellQuote))
  const ancestorHides = masks.filter(holdsRoleTree).flatMap(maskBinds)
  const hides = masks.filter((mask) => !holdsRoleTree(mask)).flatMap(maskBinds)
  const words = [...repositoryBind, ...ancestorHides, ...roleBinds, ...hides].join(" ")
  return `exec bwrap --dev-bind / / ${words} --die-with-parent -- ${shellQuote(shell)} -c ${shellQuote(command)}`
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
