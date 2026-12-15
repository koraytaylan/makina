/**
 * Confines a factory role to its own checkout (CHECKOUT_ONLY_RULE): its file
 * tools reach nothing outside the checkout except the trees its spawn names
 * readable, and its shell runs in the platform's sandbox, which hides the user's
 * home and the per-user and scratch trees: bubblewrap shows each as an empty
 * root, Seatbelt refuses it. The rest of the system stays visible but read-only.
 * The checkout, its Git directories, its build directory, the Git configuration,
 * the toolchains it builds with, the readable trees and, when Git there signs,
 * the signing sockets and GnuPG home stay reachable inside the hidden roots; of
 * these only the checkout, its Git directories, the build directory, the
 * writable toolchain trees and the GnuPG home are writable.
 */
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import process from "node:process"
import { refusalOf } from "./errorMessage.ts"
import { existingCanonicalPaths, presentPaths } from "./existingPaths.ts"
import { canonicalPath, canonicalPaths } from "./fsCanonicalPath.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"
import { inPathTree } from "./planPaths.ts"
import {
  checkoutOnlyHiddenRoots,
  roleBuildDirectories,
  SCRATCH_ROOT,
} from "./roleCheckoutOnlyRoots.ts"
import {
  type CheckoutOnlyShellScope,
  type Confinement,
  namedPathTargets,
  probeSandbox,
  type WritableScope,
} from "./roleConfinement.ts"
import { HOME_CONTAINERS, HOST_TREES, ROLE_EXECUTABLE } from "./roleHomeTrees.ts"
import { PROCESS_NAMESPACE_WORDS, sandboxProbeCommand } from "./roleSandboxBubblewrap.ts"
import { seatbeltProbeCommand } from "./roleSandboxSeatbelt.ts"
import { signingTrees } from "./roleSigning.ts"
import {
  readOnlyToolchainCaches,
  roleToolchains,
  TOOLCHAIN_HOMES,
  toolchainPaths,
  toolchainsVariable,
} from "./toolchains.ts"
import type { PermissionRule } from "./types.ts"

/** A trailing `bin` directory of a `PATH` entry, which a toolchain root drops. */
const TRAILING_BIN = /\/bin\/?$/u

/** Home-relative Git configuration a checkout-only shell reads, so Git keeps the user's identity. */
const GIT_CONFIGURATION: readonly string[][] = [[".gitconfig"], [".config", "git"]]

/**
 * This plugin's own source tree, which no role reaches. The second host's hook program and the modules it imports
 * live here, so a role may neither read nor write it: a rewritten hook would decide every later call.
 */
const PLUGIN_CODE_ROOT = resolve(import.meta.dir, "..", "..", "..")

/**
 * The host programs a checkout-only shell must never rewrite, each as its link on the role's `PATH` (or
 * as given) and at its canonical location: the interpreter that runs every PreToolUse hook, and each
 * direct-host launcher the `PATH` names. A rewritten one would decide the role's later calls or the host's
 * next launch. Only the ones that exist are pinned: `links` are the names on the `PATH` (symbolic links
 * counted as themselves) and `programs` the canonical files they resolve to.
 */
async function pinnedHostPrograms(
  variables: Readonly<Record<string, string | undefined>>,
  interpreter: string,
): Promise<{ links: string[]; programs: string[] }> {
  const launchers = (variables.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.startsWith("/"))
    .map((dir) => join(dir, ROLE_EXECUTABLE))
  const raws = [interpreter, ...launchers]
  const links = await Promise.all(
    raws.map(async (raw) => join(await canonicalPath(dirname(raw)), basename(raw))),
  )
  return { links: await presentPaths(links), programs: await existingCanonicalPaths(raws) }
}

/**
 * The toolchain trees under the home directory a checkout-only shell keeps writable: each home `PATH` entry's
 * tool root (the entry without its `bin`, or the entry itself inside a shared container such as `~/.local`) and
 * the named toolchain homes (`CARGO_HOME`, `RUSTUP_HOME`, ...). A tree that is, holds or lies inside a host's own
 * tree, the plugin's code or the repository is never kept. `held` lists the paths that stay read-only wherever
 * roleWritableScope finds them inside a tree the shell writes: each program's bin directory, the Bun install cache
 * (readOnlyToolchainCaches) and the directory and file of each pinned host program (see pinnedHostPrograms).
 */
async function homeToolchains(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
  interpreter: string,
): Promise<{ writable: string[]; held: string[] }> {
  const home = await canonicalPath(variables.HOME || homedir())
  const containers = HOME_CONTAINERS.map((parts) => join(home, ...parts))
  // A program directory's tool root drops its `bin`, unless that root is a shared container.
  const toolRoot = (dir: string): string => {
    const root = dir.replace(TRAILING_BIN, "")
    if (containers.includes(root)) {
      return dir
    }
    return root
  }
  const declared = roleToolchains(variables)
  const candidates: string[] = []
  // The bin directories the role's programs run from: the declared toolchains', or every PATH entry when none is declared.
  let binDirs: string[]
  if (declared === undefined) {
    // A run without declared toolchains (an older plan, a repair) keeps every home toolchain.
    binDirs = (variables.PATH ?? "").split(delimiter).filter((entry) => entry.startsWith("/"))
    candidates.push(
      ...binDirs.map(toolRoot),
      ...TOOLCHAIN_HOMES.map(([variable, fallback]) => variables[variable] || join(home, fallback)),
    )
  } else {
    const { dirs, homes } = await toolchainPaths(declared, variables, home)
    binDirs = dirs
    candidates.push(...dirs.map(toolRoot), ...homes)
  }
  const off = await existingCanonicalPaths([
    ...HOST_TREES.map((parts) => join(home, ...parts)),
    PLUGIN_CODE_ROOT,
    confinement.repository,
    confinement.commonDirectory,
  ])
  const kept = await existingCanonicalPaths(candidates)
  const pinned = await pinnedHostPrograms(variables, interpreter)
  const usable = kept.filter(
    (path) =>
      inPathTree(path, home) &&
      !containers.includes(path) &&
      !off.some((tree) => inPathTree(path, tree) || inPathTree(tree, path)),
  )
  const held = await existingCanonicalPaths([
    ...binDirs,
    ...readOnlyToolchainCaches(variables, home),
    ...pinned.links.map((path) => dirname(path)),
    ...pinned.programs.map((path) => dirname(path)),
    ...pinned.programs,
  ])
  return { writable: usable, held }
}

/**
 * The characters that open a glob's dynamic part: a wildcard, a character class or a brace alternation. A
 * bare `]` or `}` is literal to a glob matcher, so a path holding one keeps its directory (the claim grammar's
 * wider set, touchClaims' GLOB_CHARACTER_PATTERN, judges plan touches and stays separate).
 */
const GLOB_WILDCARD_PATTERN = /[*?[{]/u

/** The role variable carrying the trees outside its checkout a role reads, `PATH`-delimited. */
const ROLE_READABLE_VARIABLE = "MAKINA_ROLE_READABLE"
/**
 * The rule that confines a role's file tools and shell to its own checkout: nothing outside it (another
 * checkout, the repository's main working tree, the plugin's code, the host's state, the user's home) is
 * read, searched or written. It is the host vocabulary's `external_directory` action, which the Code
 * Mode host enforces natively and both adapters enforce again on every file-tool path and in the sandboxed shell.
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
 * The refusal for a checkout-only role's file-tool `path` (named against `cwd`, links followed), or
 * undefined when it lies inside the role's checkout or one of the host's `allowed` trees at each place the
 * kernel may open it (namedPathTargets). An allowed tree that cannot be resolved for a reason other than
 * absence rejects with that cause, never a refusal.
 */
export async function checkoutOnlyRefusal(
  path: string,
  cwd: string,
  confinement: Confinement,
  allowed: readonly string[] = [],
): Promise<string | undefined> {
  const targets = await namedPathTargets(path, cwd)
  const checkout = await canonicalPath(confinement.checkout)
  const outside = targets.filter((target) => !inPathTree(target, checkout))
  if (outside.length === 0) {
    return undefined
  }
  const trees = await canonicalPaths(allowed)
  if (outside.every((target) => trees.some((tree) => inPathTree(target, tree)))) {
    return undefined
  }
  return outsideCheckoutRefusal(path, confinement)
}

/** The refusal a checkout-only role receives for a path outside its checkout. */
export function outsideCheckoutRefusal(path: string, confinement: Confinement): string {
  return refusalOf(
    `${path} is outside your checkout ${confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`,
  )
}

/**
 * The directory a glob `pattern` can match nothing outside of: its text before the first wildcard
 * character, cut back to the last separator. A pattern with no static directory searches its base.
 */
export function globStaticDirectory(pattern: string): string {
  const special = pattern.search(GLOB_WILDCARD_PATTERN)
  let literal = pattern
  if (special !== -1) {
    literal = pattern.slice(0, special)
  }
  return literal.slice(0, literal.lastIndexOf("/") + 1) || "."
}

/** Process-wide registry key of the memoized checkout-only sandbox probe. */
export const CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY = "role-checkout-only-sandbox"

/**
 * The probe of the checkout-only sandbox: the view {@link checkoutOnlyCommand} gives a checkout-only role's
 * shell, which needs a process namespace and a tmpfs over the scratch root on top of the plain sandbox. `extra`
 * names further words the view needs.
 */
export function checkoutOnlySandboxProbeCommand(extra: readonly string[] = []): string {
  return sandboxProbeCommand([
    ...PROCESS_NAMESPACE_WORDS,
    "--tmpfs",
    SCRATCH_ROOT,
    "--die-with-parent",
    ...extra,
  ])
}

/**
 * Whether this host can run a checkout-only role's shell (see checkoutOnlyCommand), probed once per
 * process. A host without that view cannot run the role's shell as a checkout-only shell; a Claude Code role
 * then refuses to start, and its Bash is refused. A probe whose outcome is unknown rejects instead (see
 * {@link probeSandbox}).
 */
export function checkoutOnlySandboxAvailable(
  checkout: string,
  extra: readonly string[] = [],
): Promise<boolean> {
  let key = CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY
  if (extra.length > 0) {
    key = `${CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY}:${extra.join("\0")}`
  }
  return probeSandbox(checkout, key, checkoutOnlyProbeCommand(extra))
}

/**
 * The command that probes the checkout-only sandbox of `platform`: Seatbelt's probe on macOS, which holds a
 * hidden root, else bubblewrap's with the `extra` words its view needs.
 */
export function checkoutOnlyProbeCommand(
  extra: readonly string[] = [],
  platform: HostPlatform = hostPlatform(),
): string {
  if (platform === "macos") {
    return seatbeltProbeCommand()
  }
  return checkoutOnlySandboxProbeCommand(extra)
}

/**
 * What a role's sandboxed shell may write beyond its own checkout, derived from its execution `variables`:
 * its build directory (the parent of `TMPDIR`), the writable trees of the plan's declared toolchains, the
 * signing homes when Git there signs, and the process temporary directory as a private tmpfs. `held` keeps
 * every toolchain's bin directory and each pinned host program read-only wherever it lies inside the checkout
 * or a writable tree, so a role cannot overwrite a program the host later runs; `readable` is the signing
 * material a shell reads. Every other path stays read-only under the sandbox's read-only root (roleConfinement.ts).
 */
export async function roleWritableScope(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
  interpreter: string = process.execPath,
): Promise<{ scope: WritableScope; readable: string[] }> {
  const home = variables.HOME || homedir()
  const [toolchains, signing] = await Promise.all([
    homeToolchains(confinement, variables, interpreter),
    signingTrees(confinement, variables, home),
  ])
  const writable = [...roleBuildDirectories(variables), ...toolchains.writable, ...signing.writable]
  // A held path is bound read-only only where the shell would otherwise write it, so the sandbox never mounts a
  // path it does not already reach.
  const shellWritable = [confinement.checkout, ...writable]
  return {
    scope: {
      writable,
      held: toolchains.held.filter((path) => shellWritable.some((tree) => inPathTree(path, tree))),
      scratch: variables.TMPDIR || undefined,
    },
    readable: signing.readable,
  }
}

/**
 * The whole shell scope of a checkout-only role whose execution variables are `variables`; their
 * `HOME`, when set, names the home directory, which the process otherwise reports.
 */
export async function checkoutOnlyShellScope(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
  interpreter: string = process.execPath,
): Promise<CheckoutOnlyShellScope> {
  const home = variables.HOME || homedir()
  const [hidden, writable, readable, trees] = await Promise.all([
    checkoutOnlyHiddenRoots(confinement),
    roleWritableScope(confinement, variables, interpreter),
    existingCanonicalPaths(GIT_CONFIGURATION.map((parts) => join(home, ...parts))),
    existingCanonicalPaths(roleReadable(variables)),
  ])
  return {
    hidden,
    ...writable.scope,
    readable: [...readable, ...trees, ...writable.readable],
  }
}

/** The trees outside its checkout a role's variables let it read. */
export function roleReadable(variables: Readonly<Record<string, string | undefined>>): string[] {
  return (variables[ROLE_READABLE_VARIABLE] ?? "").split(delimiter).filter(Boolean)
}

/** Whether `target` (canonical) lies in a tree a role's `variables` name readable (roleReadable). */
export async function inReadableTree(
  target: string,
  variables: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const trees = await canonicalPaths(roleReadable(variables))
  return trees.some((tree) => inPathTree(target, tree))
}

/**
 * The rules that let a checkout-only role reach `trees` outside its checkout, each tree and
 * everything under it, after the blanket `external_directory` deny; the adapters still refuse a
 * write there, so a readable tree is only read.
 */
export function readableTreeRules(trees: readonly string[]): PermissionRule[] {
  return trees.flatMap((tree) =>
    [tree, join(tree, "*"), join(tree, "**")].map(
      (resource): PermissionRule => ({ ...CHECKOUT_ONLY_RULE, resource, effect: "allow" }),
    ),
  )
}

/** The role variables that carry a spawn's toolchains and readable trees to both hosts' sandboxes. */
export function checkoutOnlyVariables(scope: {
  toolchains?: readonly string[]
  readable?: readonly string[]
}): Record<string, string> {
  const variables: Record<string, string> = {}
  if (scope.toolchains !== undefined) {
    Object.assign(variables, toolchainsVariable(scope.toolchains))
  }
  if (scope.readable !== undefined && scope.readable.length > 0) {
    variables[ROLE_READABLE_VARIABLE] = scope.readable.join(delimiter)
  }
  return variables
}

export { GLOB_WILDCARD_PATTERN, PLUGIN_CODE_ROOT }
