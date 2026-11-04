/**
 * The toolchains a plan's roles may run in their checkout-only shell. A plan
 * names them in `PLAN.md` frontmatter (`toolchains: [cargo, git]`), its
 * authors discover them while authoring, and the host checks the list against
 * the login `PATH` before review and approval, so a run never discovers a
 * missing tool by failing inside its sandbox. An amendment may extend it.
 */
import { homedir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { inPathTree } from "./planPaths.ts"
import type { FactoryConfig, Gate, Plan } from "./types.ts"

/** One toolchain name: a bare program name, never a path or shell syntax. */
const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u

/** A program word written as a path from the root or the home: `/...`, `~/...` or `$HOME/...`. */
const PATH_FORM = /^(?:\/|~\/|\$HOME\/)/u

/** The program a command word runs: its name, or the basename of a path-form word. */
function programName(word: string): string {
  if (PATH_FORM.test(word)) {
    return basename(word)
  }
  return word
}

/** Shell control operators that start a new simple command. */
const COMMAND_SEPARATOR = /&&|\|\||[;|&()\n]/u

/** The blanks between a simple command's words. */
const WHITESPACE = /\s+/u

/** A leading `NAME=value` environment assignment of a simple command. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u

/** A prefix command's own argument, such as `timeout 60s`'s duration or `nice 10`'s niceness. */
const PREFIX_ARGUMENT = /^\d+(?:\.\d+)?[smhd]?$/u

/** Words that start a command without being its program. */
const COMMAND_PREFIXES = new Set(["env", "exec", "command", "time", "nice", "nohup", "timeout"])

/** Shell words a command may start with that are not programs on the `PATH`. */
const SHELL_WORDS = new Set([
  "cd",
  "export",
  "set",
  "unset",
  "test",
  "[",
  "[[",
  "true",
  "false",
  "echo",
  "printf",
  "if",
  "then",
  "else",
  "fi",
  "for",
  "while",
  "do",
  "done",
  "!",
  "{",
  "}",
])

/** The variable naming a toolchain data home and its home-relative default, as one table entry. */
type ToolchainHome = readonly [string, string]

const CARGO_HOMES: readonly ToolchainHome[] = [
  ["CARGO_HOME", ".cargo"],
  ["RUSTUP_HOME", ".rustup"],
]
// Go writes its module cache under GOPATH and its build cache under ~/.cache, which is a shared container
// a sandbox binds only alone, so the build cache is named as a home of its own.
const GO_HOMES: readonly ToolchainHome[] = [
  ["GOPATH", "go"],
  ["GOCACHE", join(".cache", "go-build")],
]
const BUN_HOMES: readonly ToolchainHome[] = [["BUN_INSTALL", ".bun"]]
const NVM_HOMES: readonly ToolchainHome[] = [["NVM_DIR", ".nvm"]]
// npm writes its package cache under ~/.npm, outside any toolchain tree.
const NPM_HOMES: readonly ToolchainHome[] = [["NPM_CONFIG_CACHE", ".npm"]]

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
function resolveInvocation(word: string, path: string, home: string): string | undefined {
  if (!PATH_FORM.test(word)) {
    return resolveProgram(word, path)
  }
  let target = join(home, word.slice(word.indexOf("/")))
  if (word.startsWith("/")) {
    target = word
  }
  return Bun.which(target, Object.fromEntries([["PATH", path]])) ?? undefined
}

/** Where `name` resolves on `path` (a `PATH` value), or undefined when it does not. */
function resolveProgram(name: string, path: string): string | undefined {
  // Bun's option is named after the variable it stands for.
  return Bun.which(name, Object.fromEntries([["PATH", path]])) ?? undefined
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

export { TOOLCHAIN_HOMES }

/**
 * The program word each simple command of a shell `command` starts, as far as plain words show it: a
 * bare name, or a path form (kept as written, so its location can be judged). A relative path such as
 * `./scripts/x.sh` runs from the checkout and is not a program.
 */
export function commandPrograms(command: string): string[] {
  const programs: string[] = []
  for (const segment of command.split(COMMAND_SEPARATOR)) {
    const words = segment.trim().split(WHITESPACE).filter(Boolean)
    const program = words.find(
      (word) =>
        !(
          ASSIGNMENT.test(word) ||
          COMMAND_PREFIXES.has(word) ||
          word.startsWith("-") ||
          PREFIX_ARGUMENT.test(word)
        ),
    )
    if (
      program !== undefined &&
      TOOLCHAIN_NAME.test(programName(program)) &&
      !SHELL_WORDS.has(programName(program))
    ) {
      programs.push(program)
    }
  }
  return programs
}

/**
 * Why a plan's `toolchains` cannot serve its run, checked against the login `PATH` of `variables`:
 * a declared name that resolves to no program, and a program an approved proof command runs from
 * under the home directory that the list leaves out. A program outside the home is part of the
 * system every sandbox keeps, so it need not be declared.
 */
export async function toolchainIssues(
  plan: Plan,
  config: Pick<FactoryConfig, "gates"> | undefined,
  variables: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  if (plan.toolchains === undefined) {
    return []
  }
  const path = variables.PATH ?? ""
  const home = await canonicalPath(variables.HOME || homedir())
  const issues = plan.toolchains
    .filter((name) => resolveProgram(name, path) === undefined)
    .map(
      (name) =>
        `PLAN.md toolchains names '${name}', which resolves to no program on the login PATH`,
    )
  const declared = new Set(plan.toolchains)
  const undeclared = new Map<string, string>()
  const runs = planCommands(plan, config).flatMap((gate) =>
    commandPrograms(gate.command)
      .map((word) => ({ word, program: programName(word), check: gate.name }))
      .filter(({ program }) => !declared.has(program)),
  )
  // A system link into the home (`/usr/local/bin/x` -> `~/...`) needs the home tree as well.
  const installed = await Promise.all(runs.map(({ word }) => installedUnderHome(word, path, home)))
  for (const [index, { program, check }] of runs.entries()) {
    if (installed[index] && !undeclared.has(program)) {
      undeclared.set(program, check)
    }
  }
  for (const [program, check] of undeclared) {
    issues.push(
      `check '${check}' runs '${program}', which is installed under the home directory; add it to PLAN.md toolchains so roles' sandboxed shells can run it`,
    )
  }
  return issues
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
