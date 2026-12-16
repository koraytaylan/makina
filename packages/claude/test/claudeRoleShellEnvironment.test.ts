import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { PERMISSION_MODULUS, PRIVATE_FILE_MODE } from "@makina/core/fsPath.ts"
import { CHECKOUT_ONLY_RULE, checkoutOnlyVariables } from "@makina/core/roleCheckoutOnly.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import {
  ENVIRONMENT_FILE_DESCRIPTOR,
  environmentArguments,
} from "@makina/core/roleShellEnvironment.ts"
import { TMP_VARIABLE, withEnv } from "@makina/core/test/env.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "../src/roleEnv.ts"
import { BASH_TIMEOUT, ROLE_BASH_TIMEOUT_MS, RUN_IN_BACKGROUND } from "../src/roleHook.ts"
import { SHELL_ENVIRONMENT_FILE } from "../src/roleHookShell.ts"
import { parseRoleRulesFile } from "../src/roleRules.ts"
import { runCommand } from "./claudeRoleCommand.ts"
import {
  ask,
  FILE_PATH,
  fixture,
  removeRoleHookFixtures,
  scratch,
  stdin,
  verdictOf,
} from "./claudeRoleHarness.ts"
import { runHookProgram, withRoleVariables } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** How a rewritten command names `tree` writable: bubblewrap's bind, or Seatbelt's write rule. */
const writableWords = (tree: string): string =>
  bySandbox(`'--bind' '${tree}' '${tree}'`, `(allow file-write* (subpath "${tree}"))`)

const ROLE_MARK = "ROLE_SHELL_MARK"
const OUTER_MARK = "OUTER_SHELL_MARK"
const SCRUBBED_MARK = "CLAUDE_CODE_SESSION_MARK"
const SECRET_VALUE = "value kept off every command line"
const COMMAND = "env"

/** A plain shell role: the whole system stays visible, read-only. */
const PLAIN_RULES: PermissionRule[] = readOnlyArchitectRules().filter(
  (rule) => rule !== CHECKOUT_ONLY_RULE,
)

const BUBBLEWRAP = await sandboxAvailable(process.cwd())

test("a Bash call's timeout and background flag are forced, whatever the model asked for", async () => {
  const f = await fixture(PLAIN_RULES)
  const verdict = await ask(f, "Bash", {
    command: "make check",
    [BASH_TIMEOUT]: 1000,
    [RUN_IN_BACKGROUND]: true,
  })
  expect(verdict.input).toMatchObject({
    [BASH_TIMEOUT]: ROLE_BASH_TIMEOUT_MS,
    [RUN_IN_BACKGROUND]: false,
  })
})

test("the environment's values reach only a private file: the rewritten command never holds one", async () => {
  const base = await fixture(PLAIN_RULES)
  const f = await withRoleVariables(base, PLAIN_RULES, { [ROLE_MARK]: SECRET_VALUE })
  const verdict = await ask(f, "Bash", { command: COMMAND })
  expect(String(verdict.input?.command)).not.toContain(SECRET_VALUE)
  const file = join(f.stateDir, SHELL_ENVIRONMENT_FILE)
  expect((await stat(file)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  // Bubblewrap reads its `--setenv` words from the file; Seatbelt's loader reads the names and values in pairs.
  expect(await readFile(file, "utf8")).toContain(
    bySandbox(`--setenv\0${ROLE_MARK}\0${SECRET_VALUE}\0`, `\0${ROLE_MARK}\0${SECRET_VALUE}\0`),
  )
})

test("a rewritten environment file never takes effect: each Bash call writes the recorded one again", async () => {
  const f = await fixture(PLAIN_RULES)
  const file = join(f.stateDir, SHELL_ENVIRONMENT_FILE)
  await ask(f, "Bash", { command: COMMAND })
  const recorded = await readFile(file, "utf8")
  await writeFile(file, "--bind\0/\0/\0")
  await ask(f, "Bash", { command: COMMAND })
  expect(await readFile(file, "utf8")).toBe(recorded)
})

test("a refused Bash call writes no environment file", async () => {
  const f = await fixture(PLAIN_RULES)
  const verdict = await ask(f, "Bash", { command: `cat ${f.rulesPath}` })
  expect(verdict.decision).toBe("deny")
  expect(existsSync(join(f.stateDir, SHELL_ENVIRONMENT_FILE))).toBe(false)
})

test("a file tool's readable trees come from the rules: the hook's own process names none of them", async () => {
  const rules = readOnlyArchitectRules()
  const f = await fixture(rules)
  const blocked = join(f.root, "README.md")
  const verdict = await withEnv(checkoutOnlyVariables({ readable: [f.root] }), () =>
    ask(f, "Read", { [FILE_PATH]: blocked }),
  )
  expect(verdict.decision).toBe("deny")
})

describe.skipIf(!BUBBLEWRAP)("under bubblewrap", () => {
  for (const [kind, rules] of [
    ["plain", PLAIN_RULES],
    ["checkout-only", readOnlyArchitectRules()],
  ] as const) {
    test(`a ${kind} role's shell has exactly its recorded environment, not the shell's it replaces`, async () => {
      const base = await fixture(rules)
      const f = await withRoleVariables(base, rules, { [ROLE_MARK]: SECRET_VALUE })
      const { command } = (await ask(f, "Bash", { command: COMMAND })).input ?? {}
      const run = await withEnv({ [OUTER_MARK]: "outer" }, () =>
        runCommand(String(command), f.checkout),
      )
      expect(run.code).toBe(0)
      expect(run.stdout).toContain(`${ROLE_MARK}=${SECRET_VALUE}\n`)
      expect(run.stdout).not.toContain(OUTER_MARK)
    })
  }

  test("a scrubbed variable of the host never reaches the shell, and the rules never record it", async () => {
    const scrubbed = Object.fromEntries([
      ["ANTHROPIC_API_KEY", "api-key"],
      [SCRUBBED_MARK, "session"],
    ])
    const f = await withEnv(scrubbed, () => fixture(PLAIN_RULES))
    const recorded = await readFile(f.rulesPath, "utf8")
    expect(recorded).not.toContain("api-key")
    const verdict = await ask(f, "Bash", { command: COMMAND })
    const run = await withEnv(scrubbed, () =>
      runCommand(String(verdict.input?.command), f.checkout),
    )
    expect(run.code).toBe(0)
    expect(run.stdout).not.toContain("api-key")
    expect(run.stdout).not.toContain(SCRUBBED_MARK)
  })

  test("the role's TMPDIR and build directory come from its rules, not from the hook's process", async () => {
    const build = await scratch()
    const roleScratch = join(build, "scratch-role")
    await mkdir(roleScratch)
    const base = await fixture(implementingArchitectRules())
    const f = await withRoleVariables(base, implementingArchitectRules(), {
      [TMP_VARIABLE]: roleScratch,
    })
    const hookScratch = join(await scratch(), "scratch-hook")
    await mkdir(hookScratch)
    const verdict = await withEnv({ [TMP_VARIABLE]: hookScratch }, () =>
      ask(f, "Bash", {
        command: `touch "$TMPDIR/inside" "${build}/built" && printf '%s' "$TMPDIR"`,
      }),
    )
    const command = String(verdict.input?.command)
    expect(command).toContain(writableWords(build))
    expect(command).not.toContain(dirname(hookScratch))
    const run = await runCommand(command, f.checkout)
    expect(run).toMatchObject({ code: 0, stdout: roleScratch })
    expect(existsSync(join(build, "built"))).toBe(true)
  })
})

describe.skipIf(!BUBBLEWRAP)("the environment file under bubblewrap", () => {
  test("the descriptor that carried the environment is closed before the shell runs", async () => {
    const base = await fixture(PLAIN_RULES)
    // An empty TMPDIR disables the recorder, which reuses the descriptor number for its job lock.
    const f = await withRoleVariables(base, PLAIN_RULES, {
      [TMP_VARIABLE]: "",
      [ROLE_MARK]: SECRET_VALUE,
    })
    const verdict = await ask(f, "Bash", {
      command: `printf '%s\\n' "$${ROLE_MARK}"; (: <&${ENVIRONMENT_FILE_DESCRIPTOR}) 2>/dev/null || echo closed`,
    })
    expect(verdict.decision).toBe("allow")
    const run = await runCommand(String(verdict.input?.command), f.checkout)
    expect(run).toMatchObject({ code: 0, stdout: `${SECRET_VALUE}\nclosed\n` })
  })

  test("the real hook program, sealed as a role process is, rewrites a Bash call that runs confined", async () => {
    const base = await fixture(implementingArchitectRules())
    const f = await withRoleVariables(base, implementingArchitectRules(), {
      [ROLE_MARK]: SECRET_VALUE,
    })
    const answer = await runHookProgram(stdin("Bash", { command: COMMAND }, f.checkout), {
      [ROLE_RULES_VARIABLE]: f.rulesPath,
      [ROLE_RULES_DIGEST_VARIABLE]: f.digest,
    })
    expect(answer.code).toBe(0)
    const verdict = verdictOf(JSON.parse(answer.stdout))
    expect(verdict.decision).toBe("allow")
    const run = await runCommand(String(verdict.input?.command), f.checkout)
    expect(run.stdout).toContain(`${ROLE_MARK}=${SECRET_VALUE}\n`)
    expect(run.stdout).not.toContain(ROLE_RULES_VARIABLE)
  })

  test("a missing environment file ends the command before bubblewrap runs it", async () => {
    const f = await fixture(implementingArchitectRules())
    const marker = join(f.checkout, "ran.txt")
    const verdict = await ask(f, "Bash", { command: `touch ${marker}` })
    await rm(join(f.stateDir, SHELL_ENVIRONMENT_FILE))
    const run = await runCommand(String(verdict.input?.command), f.checkout)
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain(SHELL_ENVIRONMENT_FILE)
    expect(existsSync(marker)).toBe(false)
  })
})

test("the environment words clear the environment first, then set each variable, each NUL-terminated", () => {
  const environment = Object.fromEntries([
    ["A", "1"],
    ["B", "x\ny"],
  ])
  expect(environmentArguments(environment)).toBe(
    "--clearenv\0--setenv\0A\x001\0--setenv\0B\0x\ny\0",
  )
  expect(environmentArguments({})).toBe("--clearenv\0")
})

test("parseRoleRulesFile refuses an environment no shell can be given, and a file without one", () => {
  const withoutEnvironment = { rules: [], confinement: null, protectedPaths: [] }
  expect(() => parseRoleRulesFile(withoutEnvironment)).toThrow(
    "refused: role rules file must hold exactly rules, confinement, protectedPaths and environment",
  )
  const entries = (name: string, value: unknown) => Object.fromEntries([[name, value]])
  const malformed: unknown[] = [
    ["A=1"],
    entries("A=B", "1"),
    entries("", "1"),
    entries("A", 1),
    entries("A", "a\0b"),
    entries("A\0B", "1"),
  ]
  for (const environment of malformed) {
    expect(() => parseRoleRulesFile({ ...withoutEnvironment, environment })).toThrow(
      "refused: role environment must map variable names to text values",
    )
  }
  const exported = Object.fromEntries([
    ["BASH_FUNC_x%%", "() { :; }"],
    ["EMPTY", ""],
  ])
  expect(parseRoleRulesFile({ ...withoutEnvironment, environment: exported }).environment).toEqual(
    exported,
  )
})
