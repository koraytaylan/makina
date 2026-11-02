/**
 * Confines a factory role to its own checkout (CHECKOUT_ONLY_RULE): its file
 * tools reach nothing outside the checkout, and its shell runs in a bubblewrap
 * sandbox that sees only the checkout, its Git directories, its build directory,
 * the Git configuration and the toolchains it builds with. Roles once spent
 * thousands of tool calls in the plugin's own code and the host's database.
 */
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { canonicalPath, lstatIfPresent } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { inPathTree } from "./planPaths.ts"
import {
  type Confinement,
  roleTreeBinds,
  SANDBOX_PROBE_TIMEOUT_MS,
  type SandboxProbe,
  shellQuote,
} from "./roleConfinement.ts"
import { runShell } from "./runShell.ts"
import type { PermissionRule } from "./types.ts"

/** A trailing `bin` directory of a `PATH` entry, which a toolchain root drops. */
const TRAILING_BIN = /\/bin\/?$/u

/** Home-relative trees that hold many tools' data at once; a toolchain inside one is bound alone. */
const HOME_CONTAINERS: readonly string[][] = [
  [],
  [".local"],
  [".local", "share"],
  [".local", "state"],
  [".config"],
  [".cache"],
]

/**
 * Home-relative trees of the hosts themselves (OpenCode, Makina, Claude Code): their code, databases,
 * logs and state. No toolchain bind ever re-exposes one, nor a tree that holds one.
 */
const HOST_TREES: readonly string[][] = [
  [".opencode"],
  [".claude"],
  [".claude.json"],
  [".local", "share", "opencode"],
  [".local", "share", "makina"],
  [".local", "state", "opencode"],
  [".local", "state", "makina"],
  [".config", "opencode"],
  [".cache", "opencode"],
  [".makina"],
]

/** Toolchain data homes beyond the PATH: the variable naming each and its home-relative default. */
const TOOLCHAIN_HOMES: readonly (readonly [string, string])[] = [
  ["CARGO_HOME", ".cargo"],
  ["RUSTUP_HOME", ".rustup"],
  ["GOPATH", "go"],
  ["BUN_INSTALL", ".bun"],
  ["NVM_DIR", ".nvm"],
]

/** Home-relative Git configuration a checkout-only shell reads, so Git keeps the user's identity. */
const GIT_CONFIGURATION: readonly string[][] = [[".gitconfig"], [".config", "git"]]

/** This plugin's own code, which no role reaches. */
const PLUGIN_CODE_ROOT = resolve(import.meta.dir, "..")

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

/** The canonical paths among `paths` that exist. */
async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async (raw) => {
      const path = await canonicalPath(raw)
      return { path, stats: await lstatIfPresent(path) }
    }),
  )
  return [...new Set(found.filter(({ stats }) => stats !== undefined).map(({ path }) => path))]
}

/**
 * The toolchain trees under the home directory a checkout-only shell keeps: each home `PATH` entry's
 * tool root (the entry without its `bin`, or the entry itself inside a shared container such as
 * `~/.local`) and the named toolchain homes (`CARGO_HOME`, `RUSTUP_HOME`, ...). A tree that is, holds
 * or lies inside a host's own tree, the plugin's code or the repository is never kept.
 */
async function homeToolchains(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const home = await canonicalPath(variables.HOME || homedir())
  const containers = HOME_CONTAINERS.map((parts) => join(home, ...parts))
  const candidates = (variables.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.startsWith("/"))
    .map((entry) => {
      const root = entry.replace(TRAILING_BIN, "")
      if (containers.includes(root)) {
        return entry
      }
      return root
    })
  for (const [variable, fallback] of TOOLCHAIN_HOMES) {
    candidates.push(variables[variable] || join(home, fallback))
  }
  const off = await existingPaths([
    ...HOST_TREES.map((parts) => join(home, ...parts)),
    PLUGIN_CODE_ROOT,
    confinement.repository,
    confinement.commonDirectory,
  ])
  const kept = await existingPaths(candidates)
  return kept.filter(
    (path) =>
      inPathTree(path, home) &&
      !containers.includes(path) &&
      !off.some((tree) => inPathTree(path, tree) || inPathTree(tree, path)),
  )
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
  scope: CheckoutOnlyShellScope,
): string {
  const words = [
    "--unshare-pid",
    "--proc",
    "/proc",
    ...scope.hidden.flatMap((root) => ["--tmpfs", root]),
    ...(scope.readable ?? []).flatMap((path) => ["--ro-bind", path, path]),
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

/**
 * What a checkout-only shell hides, keeps writable and keeps readable: `hidden` roots behind a tmpfs,
 * then `readable` paths bound read-only and `writable` ones (the build directory and toolchains)
 * bound back writable, after which the role's own trees are bound.
 */
export interface CheckoutOnlyShellScope {
  hidden: readonly string[]
  writable: readonly string[]
  readable?: readonly string[]
}

/**
 * The whole shell scope of a checkout-only role whose execution variables are `variables`; their
 * `HOME`, when set, names the home directory, which the process otherwise reports.
 */
export async function checkoutOnlyShellScope(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
): Promise<CheckoutOnlyShellScope> {
  const home = variables.HOME || homedir()
  const [hidden, toolchains, readable] = await Promise.all([
    checkoutOnlyHiddenRoots(confinement),
    homeToolchains(confinement, variables),
    existingPaths(GIT_CONFIGURATION.map((parts) => join(home, ...parts))),
  ])
  return { hidden, writable: [...roleBuildDirectories(variables), ...toolchains], readable }
}
