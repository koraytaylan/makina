import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { taskWorktreePath } from "../src/checkpoint.ts"
import { LOOPBACK_HOST } from "../src/claude/bridgeProtocol.ts"
import type { RoleSpec } from "../src/claude/roleContract.ts"
import { ROLE_RULES_VARIABLE } from "../src/claude/roleEnv.ts"
import { hookResponse, type RulesSeal } from "../src/claude/roleHook.ts"
import { RULES_FILE } from "../src/claude/roleProcessStateFiles.ts"
import { rulesFileDigest } from "../src/claude/roleRules.ts"
import type { Session } from "../src/claude/roleSession.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { BASH_PROGRAM } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { LOGIN_PATH_REGISTRY_KEY } from "../src/loginPath.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
import { CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY } from "../src/roleCheckoutOnly.ts"
import {
  type Confinement,
  roleConfinement,
  SANDBOX_REGISTRY_KEY,
  type SandboxProbe,
} from "../src/roleConfinement.ts"
import type { PermissionRule } from "../src/types.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, removeFixtures, scratchInto } from "./execution.ts"

/**
 * Role hook fixture directories made and not yet removed. Each suite that makes fixtures
 * registers {@link removeRoleHookFixtures} as its own top-level `afterEach`, because this
 * module is evaluated once per test process and cannot register a hook for every file.
 */
const roleHookDirectories: string[] = []

/** Commits the fixture files every role checkout starts from. */
async function seedRepository(root: string): Promise<void> {
  await writeFile(join(root, "README.md"), "fixture\n")
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await commitAll(root, "test: seed repository")
}

/** A role's checkout linked into a repository at `.makina/checkout`, as a task checkout is. */
async function linkedCheckout(root: string): Promise<string> {
  await seedRepository(root)
  await mkdir(join(root, ".makina"))
  const checkout = join(root, ".makina", "checkout")
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  return checkout
}

/** The confinement a role is given, or none. */
function confinementFor(confined: boolean, confinement: Confinement): Confinement | undefined {
  if (!confined) {
    return undefined
  }
  return confinement
}

/** A stdin whose write never calls back, as a child that stopped reading with its pipe full; `destroyed` closes it. */
export function stalledStdin(destroyed = false) {
  return { destroyed, writableEnded: false, write: () => false }
}

/** A stdin whose write confirms at once, as a child that keeps reading its pipe. */
export function drainingStdin() {
  return {
    destroyed: false,
    writableEnded: false,
    write: (_line: string, done: (error?: Error | null) => void) => {
      done(null)
      return true
    },
  }
}

/** The deadline a stalled write must be refused at. */
export const STALLED_DEADLINE_MS = 20

/**
 * A role session holding only the fields a step under test sets; the rest start as a fresh session's
 * empty collections or unset fields. The one cast of a partial session lives here.
 */
export function partialSession(fields: Partial<Record<keyof Session, unknown>>): Session {
  return {
    controls: new Map(),
    abandoned: new Set(),
    failure: undefined,
    retainedTextCharacters: 0,
    ...fields,
  } as Session
}

/** A session whose child carries the given stdin, with no control request in flight. */
export function sessionWithStdin(childStdin: unknown): Session {
  return partialSession({ child: { stdin: childStdin } })
}

/** A started session over the given stdin, with no turn in flight. */
export function liveSession(childStdin: unknown): Session {
  return partialSession({
    spec: { sessionId: SESSION_ID },
    child: { stdin: childStdin },
    events: [],
    turns: new Map(),
    pendingTurn: undefined,
  })
}

/**
 * Make a fresh role hook fixture directory under the fixtures root. The fixtures root sits outside the process
 * TMPDIR tree: a role's shell mounts an empty tmpfs over its own TMPDIR, which would hide the fixture's main working
 * tree and checkout from the sandboxed command under test.
 */
export const scratch = scratchInto(roleHookDirectories, "makina-role-hook-")
/** Remove every role hook fixture made so far, with its build directories. */
export const removeRoleHookFixtures = (): Promise<void> =>
  removeFixtures(roleHookDirectories.splice(0))

export const TOKEN = "bridge-secret-7f3a"
/** The checkout a role is confined to in the rules suites, and the confinement that names it. */
export const CHECKOUT = "/repo/.makina/checkout"
export const CONFINEMENT = {
  checkout: CHECKOUT,
  repository: "/repo",
  gitDirectory: "/repo/.git/wt",
  commonDirectory: "/repo/.git",
}
/** The role session id the stream-json fixtures and role process suites share. */
export const SESSION_ID = "6f1c2a4e-8b7d-4c3a-9e2f-1a2b3c4d5e6f"
export const TOOL_NAME = "tool_name"
export const TOOL_INPUT = "tool_input"
export const FILE_PATH = "file_path"
export const OLD_STRING = "old_string"
export const NEW_STRING = "new_string"
export const INPUT_REFUSAL =
  "refused: role enforcement failed: role hook input must name a tool, its input and an absolute cwd"
export const RULES_ENV_REFUSAL = `refused: role enforcement failed: ${ROLE_RULES_VARIABLE} must name the role's rules file`

/** A developer's rules with one task touch, the shape developerRules produces. */
export const DEVELOPER_RULES: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: "src/a.ts", effect: "allow" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.verify, resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.task, resource: "*", effect: "deny" },
]

/** Claude Code's stdin for one tool call. */
export function stdin(toolName: string, toolInput: Record<string, unknown>, cwd: string): string {
  return JSON.stringify({ [TOOL_NAME]: toolName, [TOOL_INPUT]: toolInput, cwd })
}

/** What Claude Code reads from the hook's answer: the decision, its reason and any rewritten input. */
export interface Verdict {
  decision: unknown
  reason: unknown
  input?: Record<string, unknown>
}

/** The verdict inside one hook answer. */
export function verdictOf(answer: Record<string, unknown> | undefined): Verdict {
  if (answer === undefined) {
    throw new Error("the hook gave no answer")
  }
  const specific = answer.hookSpecificOutput as Record<string, unknown>
  return {
    decision: specific.permissionDecision,
    reason: specific.permissionDecisionReason,
    input: specific.updatedInput as Record<string, unknown> | undefined,
  }
}

export interface Fixture {
  checkout: string
  /** The shared state root every role's directory sits under, which the role's mask covers. */
  stateRoot: string
  stateDir: string
  rulesPath: string
  /** The digest the engine seals the rules file with; the hook refuses the file without it. */
  digest: string
  root: string
  confinement: Confinement
}

/** A role's spec for the given rules; the tests that need a different spec override fields. */
export function roleSpec(f: Fixture, rules: PermissionRule[], confined = true): RoleSpec {
  return {
    sessionId: "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10",
    title: "role",
    cwd: f.checkout,
    pin: { model: "haiku", effort: "low" },
    rules,
    env: {},
    stateDir: f.stateDir,
    confinement: confinementFor(confined, f.confinement),
    bridge: { url: `http://${LOOPBACK_HOST}:4100/mcp`, token: TOKEN },
    maskPaths: [f.stateRoot],
  }
}

/**
 * A role with the given rules, its rules file written as the engine writes it. A `mainTree` role's checkout
 * is the repository's main working tree, whose `.git` is the shared Git directory; otherwise it is a linked checkout.
 */
export async function fixture(
  rules: PermissionRule[],
  confined = true,
  mainTree = false,
): Promise<Fixture> {
  const root = await scratch()
  await initTestRepository(root)
  let checkout = root
  if (mainTree) {
    await seedRepository(root)
  } else {
    checkout = await linkedCheckout(root)
  }
  const stateRoot = await scratch()
  const stateDir = join(stateRoot, "role")
  await mkdir(stateDir)
  const confinement = await roleConfinement(checkout)
  const rulesPath = join(stateDir, RULES_FILE)
  const made: Fixture = { checkout, stateRoot, stateDir, rulesPath, digest: "", root, confinement }
  const { rulesFile } = roleFlags(roleSpec(made, rules, confined))
  await writeFile(rulesPath, JSON.stringify(rulesFile))
  return { ...made, digest: rulesFileDigest(rulesFile) }
}

/** The seal the hook receives for a rules path: the fixture's engine-written digest. */
export function sealFor(f: Fixture, path: string | undefined): RulesSeal {
  return { path, digest: f.digest }
}

/** Answers one tool call against the fixture's rules, as the hook process does. */
export async function ask(
  f: Fixture,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd = f.checkout,
): Promise<Verdict> {
  return verdictOf(
    await hookResponse(stdin(toolName, toolInput, cwd), { path: f.rulesPath, digest: f.digest }),
  )
}

/** A role checkout linked under the repository's factory state, as task and integration checkouts are. */
export async function factoryTaskCheckout(root: string): Promise<string> {
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await commitAll(root, "test: ignore factory state")
  return factoryTaskCheckoutNamed(root, "task")
}

/** Another linked checkout `name` beside the first, as a run's sibling task checkouts are. */
export async function factoryTaskCheckoutNamed(root: string, name: string): Promise<string> {
  const checkout = taskWorktreePath(root, "plan", name)
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  return checkout
}

/**
 * Runs `body` as a host without bubblewrap. The login PATH every shell uses holds Git and setsid alone, plus what
 * `furnish` adds, so the real probes fail: the start gate refuses a role and the hook refuses its Bash. The sandbox
 * probes memoized for the hook are cleared for the body and restored after it.
 */
export async function withoutBubblewrap<T>(
  body: () => Promise<T>,
  furnish?: (bare: string) => Promise<void>,
): Promise<T> {
  const bare = await scratch()
  await symlink(String(Bun.which("git")), join(bare, "git"))
  await symlink(String(Bun.which("setsid")), join(bare, "setsid"))
  await furnish?.(bare)
  const probes = [SANDBOX_REGISTRY_KEY, CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY].map((key) =>
    reloadSafeRegistry<SandboxProbe>(key, () => ({})),
  )
  const savedProbes = probes.map((probe) => probe.probe)
  const login = reloadSafeRegistry<{ path?: Promise<string | undefined> }>(
    LOGIN_PATH_REGISTRY_KEY,
    () => ({}),
  )
  const savedLogin = login.path
  for (const probe of probes) {
    probe.probe = undefined
  }
  login.path = Promise.resolve(bare)
  try {
    return await withEnv(Object.fromEntries([["PATH", bare]]), body)
  } finally {
    probes.forEach((probe, index) => {
      probe.probe = savedProbes[index]
    })
    login.path = savedLogin
  }
}

/** Runs a rewritten Bash command as Claude Code's shell does: `bash -c` in the role's checkout. */
export async function runCommand(command: string, cwd: string) {
  const child = Bun.spawn([BASH_PROGRAM, "-c", command], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code: await child.exited, stdout, stderr }
}
