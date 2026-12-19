/**
 * The toolchains a plan's roles may run in their checkout-only shell. A plan
 * names them in `PLAN.md` frontmatter (`toolchains: [cargo, git]`), its
 * authors discover them while authoring, and the host checks the list against
 * the login `PATH` before review and approval, so a run never discovers a
 * missing tool by failing inside its sandbox. An amendment may extend it.
 */
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import process from "node:process"
import { PATH_KEY } from "./externalKeys.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { statSignature } from "./fsPath.ts"
import { inPathTree } from "./planPaths.ts"
import { mapSequentially } from "./sequential.ts"
import { commandPrograms, PATH_FORM, programName, TOOLCHAIN_NAME } from "./toolchainCommands.ts"
import type { FactoryConfig, Gate, Plan } from "./types.ts"

/** The variable naming a toolchain data home and its home-relative default, as one table entry. */
type ToolchainHome = readonly [string, string]

const CARGO_HOMES: readonly ToolchainHome[] = [
  ["CARGO_HOME", ".cargo"],
  ["RUSTUP_HOME", ".rustup"],
]
function platformCachePath(subdirectory: string): string {
  if (process.platform === "darwin") {
    return join("Library", "Caches", subdirectory)
  }
  return join(".cache", subdirectory)
}

function platformPnpmHome(): string {
  if (process.platform === "darwin") {
    return join("Library", "pnpm")
  }
  return join(".local", "share", "pnpm")
}

// Go writes its module cache under GOPATH and its build cache under ~/Library/Caches/go-build on
// macOS or ~/.cache/go-build elsewhere; each cache/home binds only its own subdirectory.
const GO_HOMES: readonly ToolchainHome[] = [
  ["GOPATH", "go"],
  ["GOCACHE", platformCachePath("go-build")],
]
const BUN_HOMES: readonly ToolchainHome[] = [["BUN_INSTALL", ".bun"]]
const NVM_HOMES: readonly ToolchainHome[] = [["NVM_DIR", ".nvm"]]
// npm writes its package cache under ~/.npm, outside any toolchain tree.
const NPM_HOMES: readonly ToolchainHome[] = [["NPM_CONFIG_CACHE", ".npm"]]
const UV_HOMES: readonly ToolchainHome[] = [
  ["UV_CACHE_DIR", join(".cache", "uv")],
  ["UV_PYTHON_INSTALL_DIR", join(".local", "share", "uv")],
]
const PIP_HOMES: readonly ToolchainHome[] = [["PIP_CACHE_DIR", platformCachePath("pip")]]
const PNPM_HOMES: readonly ToolchainHome[] = [
  ["PNPM_HOME", platformPnpmHome()],
  ["npm_config_store_dir", join(platformPnpmHome(), "store")],
]

/**
 * Every toolchain data home a checkout-only shell keeps beyond the `PATH`, in the order its binds are
 * made. Each program's own homes below are drawn from this table.
 */
const TOOLCHAIN_HOMES: readonly ToolchainHome[] = [
  ...CARGO_HOMES,
  ...GO_HOMES,
  ...BUN_HOMES,
  ...NVM_HOMES,
  ...NPM_HOMES,
  ...UV_HOMES,
  ...PIP_HOMES,
  ...PNPM_HOMES,
]

/**
 * Toolchain data homes a program needs beyond its own directory: the variable naming each and its
 * home-relative default. A rustup proxy, for one, runs the toolchain under `RUSTUP_HOME`.
 */
const PROGRAM_HOMES: ReadonlyMap<string, readonly ToolchainHome[]> = new Map([
  ...["cargo", "rustc", "rustup", "rustfmt", "rustdoc", "clippy-driver", "rust-analyzer"].map(
    (name): [string, readonly ToolchainHome[]] => [name, CARGO_HOMES],
  ),
  ["go", GO_HOMES],
  ["bun", BUN_HOMES],
  ["bunx", BUN_HOMES],
  ...["node", "npm", "npx", "corepack"].map((name): [string, readonly ToolchainHome[]] => [
    name,
    [...NVM_HOMES, ...NPM_HOMES],
  ]),
  ["uv", UV_HOMES],
  ["uvx", UV_HOMES],
  ...["pip", "pip3"].map((name): [string, readonly ToolchainHome[]] => [name, PIP_HOMES]),
  ["pnpm", [...NVM_HOMES, ...PNPM_HOMES]],
  ["pnpx", [...NVM_HOMES, ...PNPM_HOMES]],
])

/** Every proof command a plan approves, with the configured gates of its repository. */
function planCommands(plan: Plan, config: Pick<FactoryConfig, "gates"> | undefined): Gate[] {
  const execution = (plan.executionChecks ?? []).flatMap((check) => [
    check,
    ...(check.actions ?? []),
    ...(check.constraints ?? []).flatMap((constraint) => constraint.checks),
  ])
  return [
    ...(config?.gates ?? []),
    ...(plan.checks ?? []),
    ...(plan.preflightChecks ?? []),
    ...(plan.setupChecks ?? []),
    ...execution,
    ...plan.tasks.flatMap((task) => [...(task.checks ?? []), ...(task.setupChecks ?? [])]),
  ]
}

/**
 * Whether the program `word` (a bare name resolved on `path`, or a path form such as `~/.bun/bin/bun`
 * resolved as written) is a file, or the target of a link, under `home`.
 */
async function installedUnderHome(word: string, path: string, home: string): Promise<boolean> {
  const resolved = resolveInvocation(word, path, home)
  if (resolved === undefined) {
    return false
  }
  return inPathTree(resolved, home) || inPathTree(await canonicalPath(resolved), home)
}

/**
 * Where a program word is an executable file: a bare name on `path`, or a path form taken as written,
 * with `~` and `$HOME` read as `home`.
 */
function resolveInvocation(
  word: string,
  path: string,
  home: string,
  cwd?: string,
): string | undefined {
  if (!PATH_FORM.test(word)) {
    return resolveProgram(word, path, cwd)
  }
  let target = join(home, word.slice(word.indexOf("/")))
  if (word.startsWith("/")) {
    target = word
  }
  return resolveProgram(target, path, cwd)
}

/** Where `name` resolves on `path` (a `PATH` value), or undefined when it does not. */
function resolveProgram(name: string, path: string, cwd?: string): string | undefined {
  return Bun.which(name, { [PATH_KEY]: path, cwd }) ?? undefined
}

/** Stat the selected executable, following links, without running the tool or reading its binary. */
function programIdentities(
  names: Iterable<string>,
  directory: string,
  variables: Readonly<Record<string, string | undefined>>,
) {
  const path = variables[PATH_KEY] ?? ""
  const home = variables.HOME || homedir()
  return mapSequentially(new Set(names), async (name) => {
    const file = resolveInvocation(name, path, home, directory)
    if (file === undefined) {
      return [name]
    }
    const info = await stat(file, { bigint: true })
    return [name, file, String(info.mode), statSignature(info)]
  })
}

/** A command a plan or a reading runs, by the name of the check or gate that holds it. */
interface NamedCommand {
  readonly name: string
  readonly command: string
}

/** What a list of toolchains and the commands that run beside them leave to refuse. */
interface ToolchainFacts {
  /** The declared names that resolve to no program on the login `PATH`, in the order declared. */
  readonly unresolved: string[]
  /** Each program installed under the home that no declared name covers, with the first command that runs it. */
  readonly undeclared: { readonly program: string; readonly check: string }[]
}

/** Bun's install cache under a Bun home: a checkout's installed dependencies are hard links into it. */
const BUN_INSTALL_CACHE = "install"

/**
 * The toolchain caches a role's shell never writes: Bun's install cache under each Bun home (`BUN_INSTALL`, or
 * `~/.bun`), and the cache directory `BUN_INSTALL_CACHE_DIR` relocates it to. A write there would change every file
 * hard-linked to it, including the plugin's own dependencies, and roles never install dependencies. Each path is
 * returned as named, whether or not it exists.
 */
export function readOnlyToolchainCaches(
  variables: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const homeCaches = BUN_HOMES.map(([variable, fallback]) =>
    join(variables[variable] || join(home, fallback), BUN_INSTALL_CACHE),
  )
  const relocated = variables.BUN_INSTALL_CACHE_DIR
  if (!relocated) {
    return homeCaches
  }
  return [...homeCaches, relocated]
}

export { planCommands, programIdentities, TOOLCHAIN_HOMES }

/**
 * The facts about `toolchains` and the `commands` that run beside them, checked against the login `PATH` of
 * `variables` and its home: a declared name that resolves to no program, and a program a command runs from
 * under the home directory that the names leave out. A program outside the home is part of the system every
 * sandbox keeps, so it need not be declared.
 */
export async function toolchainFacts(
  declaration: {
    readonly toolchains: readonly string[]
    readonly commands: readonly NamedCommand[]
  },
  variables: Readonly<Record<string, string | undefined>>,
): Promise<ToolchainFacts> {
  const path = variables.PATH ?? ""
  const home = await canonicalPath(variables.HOME || homedir())
  const unresolved = declaration.toolchains.filter(
    (name) => resolveProgram(name, path) === undefined,
  )
  const declared = new Set(declaration.toolchains)
  const undeclared = new Map<string, string>()
  const runs = declaration.commands.flatMap((entry) =>
    commandPrograms(entry.command)
      .map((word) => ({ word, program: programName(word), check: entry.name }))
      .filter(({ program }) => !declared.has(program)),
  )
  // A system link into the home (`/usr/local/bin/x` -> `~/...`) needs the home tree as well.
  const installed = await Promise.all(runs.map(({ word }) => installedUnderHome(word, path, home)))
  for (const [index, { program, check }] of runs.entries()) {
    if (installed[index] && !undeclared.has(program)) {
      undeclared.set(program, check)
    }
  }
  return {
    unresolved,
    undeclared: [...undeclared].map(([program, check]) => ({ program, check })),
  }
}

/**
 * Why a plan's `toolchains` cannot serve its run, checked against the login `PATH` of `variables`
 * as {@link toolchainFacts} reads it, over the plan's approved proof commands and the configured gates.
 */
export async function toolchainIssues(
  plan: Plan,
  config: Pick<FactoryConfig, "gates"> | undefined,
  variables: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  if (plan.toolchains === undefined) {
    return []
  }
  const facts = await toolchainFacts(
    { toolchains: plan.toolchains, commands: planCommands(plan, config) },
    variables,
  )
  return [
    ...facts.unresolved.map(
      (name) =>
        `PLAN.md toolchains names '${name}', which resolves to no program on the login PATH`,
    ),
    ...facts.undeclared.map(
      ({ program, check }) =>
        `check '${check}' runs '${program}', which is installed under the home directory; add it to PLAN.md toolchains so roles' sandboxed shells can run it`,
    ),
  ]
}

/**
 * What running the `names` programs needs: the directories each program and the target of its link
 * live in (`dirs`), and the toolchain data homes it is known to use (`homes`, such as `RUSTUP_HOME`
 * for a rustup proxy). The caller turns a directory into its toolchain root.
 */
export async function toolchainPaths(
  names: readonly string[],
  variables: Readonly<Record<string, string | undefined>>,
  home: string,
): Promise<{ dirs: string[]; homes: string[] }> {
  const path = variables.PATH ?? ""
  const resolved = names
    .map((name) => resolveProgram(name, path))
    .filter((program): program is string => program !== undefined)
  const targets = await Promise.all(resolved.map((program) => canonicalPath(program)))
  const homes = names.flatMap((name) =>
    (PROGRAM_HOMES.get(name) ?? []).map(
      ([variable, fallback]) => variables[variable] || join(home, fallback),
    ),
  )
  return { dirs: [...resolved, ...targets].map((program) => dirname(program)), homes }
}

/** The toolchain names a plan's frontmatter value declares, with every refusal it earns. */
export function parseToolchains(value: unknown): { toolchains?: string[]; issues: string[] } {
  if (value === undefined) {
    return { issues: [] }
  }
  if (
    !Array.isArray(value) ||
    value.some((name) => typeof name !== "string" || !TOOLCHAIN_NAME.test(name))
  ) {
    return {
      issues: ["PLAN.md: toolchains must be a list of program names (cargo, git, node, ...)"],
    }
  }
  if (new Set(value).size !== value.length) {
    return { issues: ["PLAN.md: toolchains contains duplicate names"] }
  }
  return { toolchains: [...(value as string[])], issues: [] }
}

/** The role variable carrying a plan's toolchain names, `PATH`-delimited, to the shell sandbox. */
export const ROLE_TOOLCHAINS_VARIABLE = "MAKINA_ROLE_TOOLCHAINS"

/** The toolchain names a role's variables carry, or undefined when its run declares none. */
export function roleToolchains(
  variables: Readonly<Record<string, string | undefined>>,
): string[] | undefined {
  const value = variables[ROLE_TOOLCHAINS_VARIABLE]
  if (value === undefined) {
    return undefined
  }
  return value.split(delimiter).filter(Boolean)
}

/** The role variable for `names`, the toolchains a role's shell keeps. */
export function toolchainsVariable(names: readonly string[]): Record<string, string> {
  return { [ROLE_TOOLCHAINS_VARIABLE]: names.join(delimiter) }
}
