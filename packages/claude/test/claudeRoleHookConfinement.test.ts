import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { gitOk } from "@makina/core/git.ts"
import { PLUGIN_CODE_ROOT } from "@makina/core/roleCheckoutOnly.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { bySandbox, SEATBELT } from "@makina/core/test/sandboxMechanism.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { parseRoleRulesFile, rulesFileDigest } from "../src/roleRules.ts"
import { roleFlags } from "../src/roleSettings.ts"
import { noProcessCarries, runCommand } from "./claudeRoleCommand.ts"
import {
  ask,
  type Fixture,
  fixture,
  removeRoleHookFixtures,
  roleSpec,
  withoutBubblewrap,
} from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

/**
 * Asks the hook for one Bash call and runs the command it is rewritten to, in the role's checkout. The hook must
 * allow the call, so the sandboxed command is the one that runs.
 */
async function runBash(f: Fixture, command: string) {
  const verdict = await ask(f, "Bash", { command })
  if (verdict.decision !== "allow") {
    throw new Error(`the hook refused ${command}: ${String(verdict.reason)}`)
  }
  return runCommand(String(verdict.input?.command), f.checkout)
}

test("a Bash call naming role state through a symbolic link is refused, and the state keeps its content", async () => {
  const base = await fixture(readOnlyArchitectRules())
  const link = join(base.root, "state-link")
  await symlink(base.stateRoot, link)
  // The rules name the state through the link, as a state home reached by a symlinked XDG path would.
  const rulesFile = parseRoleRulesFile(
    roleFlags(roleSpec(base, readOnlyArchitectRules())).rulesFile,
  )
  const linked = { ...rulesFile, protectedPaths: [link] }
  await writeFile(base.rulesPath, JSON.stringify(linked))
  const f = { ...base, digest: rulesFileDigest(linked) }
  const verdict = await ask(f, "Bash", { command: `cat ${f.rulesPath}; echo ran` })
  expect(verdict.decision).toBe("deny")
  expect(verdict.reason).toContain("holds role state")
  expect(await readFile(f.rulesPath, "utf8")).toBe(JSON.stringify(linked))
})

// Removing bubblewrap from the PATH names no host without Seatbelt; on macOS claudeRoleShellSandboxRequired.test.ts
// and claudeRoleSeatbeltStart.test.ts prove the refusal.
describe.skipIf(SEATBELT)("on a host whose sandbox is bubblewrap", () => {
  test("without bubblewrap, a Bash call is refused and its command is never run", async () => {
    const f = await fixture(implementingArchitectRules())
    const created = join(f.checkout, "never.txt")
    const verdict = await withoutBubblewrap(() =>
      ask(f, "Bash", { command: `printf ran > ${created}` }),
    )
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("bubblewrap cannot create the sandbox")
    expect(verdict.input).toBeUndefined()
    expect(existsSync(created)).toBe(false)
  })
})

/**
 * Rules whose shell is allowed without the checkout-only deny, so the role's shell sees the home directory and the
 * repository, which it reaches read-only except its checkout.
 */
const PLAIN_SHELL_RULES: PermissionRule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
]

/** The error a sandboxed write into the read-only main working tree gets. */
const READ_ONLY = bySandbox("Read-only file system", "Operation not permitted")

/** A path written backwards, so a command that reverses it at run time names the path only in that run. */
const reversed = (path: string): string => [...path].reverse().join("")

/** Whether this host creates the sandboxes the tests below run their commands in. */
const BUBBLEWRAP = await sandboxAvailable(process.cwd())

/** A host file outside every private root, which a checkout-only role's Bash must still not read. */
const HOST_FILE = bySandbox("/etc/hostname", "/private/etc/hosts")
/** The end of that file's name, which the command below adds at run time. */
const HOST_FILE_ENDING = bySandbox("name", "s")

/** How long the background process waits before it writes, so it would write after its command returned. */
const BACKGROUND_DELAY_SECONDS = 1
/** How long a sandboxed shell gets to reach its command; the two-second sleep starts only after that. */
const COMMAND_START_POLL = { attempts: 400, intervalMs: 25 }
/** How long a command's process gets to end, writing first if it may, before the test looks: about four seconds. */
const WRITER_END_POLL = { attempts: 160, intervalMs: 25 }
/** Longest a signalled-shell test may take: the shell's start under load, then the command's end. */
const SIGNALLED_SHELL_TEST_MS = 20_000

/**
 * Runs a command that writes `name` two seconds after it starts, in the role's sandboxed shell and a process group
 * of its own, sends that group `signal` once the command itself runs, and tells whether the command still wrote, once
 * no process of it remains.
 * The signal waits for the command, never for a fixed time after the shell started: under load a fixed time falls
 * inside the shell's own startup, which forks through the moment the signal is delivered, and a process forked in
 * that moment may not be among those the signal reaches.
 */
async function wroteAfterSignal(f: Fixture, name: string, signal: "SIGTERM" | "SIGKILL") {
  const late = join(f.checkout, name)
  const started = join(f.checkout, `started-${name}`)
  const marker = `makina-signalled-${randomUUID()}`
  const command = `: ${marker}; echo started > ${started}; sleep 2; echo late > ${late}`
  const verdict = await ask(f, "Bash", { command })
  const shell = spawn(BASH_PROGRAM, ["-c", String(verdict.input?.command)], {
    cwd: f.checkout,
    detached: true,
    stdio: "ignore",
  })
  const exited = new Promise<void>((resolve) => shell.once("exit", () => resolve()))
  if (!(await pollUntil(() => existsSync(started), COMMAND_START_POLL))) {
    throw new Error("the sandboxed shell never reached its command")
  }
  // The shell's own group is its process group, which is the only group this test created.
  process.kill(-(shell.pid ?? 0), signal)
  await within(exited, "signalled shell exit")
  if (!(await pollUntil(() => noProcessCarries(marker), WRITER_END_POLL))) {
    throw new Error("a process of the signalled command never ended")
  }
  return existsSync(late)
}

describe.skipIf(!BUBBLEWRAP)("under bubblewrap, group 1", () => {
  test("a checkout-only role's Bash masks protected state outside the hidden roots as well", async () => {
    const base = await fixture(readOnlyArchitectRules())
    const rulesFile = parseRoleRulesFile(
      roleFlags(roleSpec(base, readOnlyArchitectRules())).rulesFile,
    )
    const masked = { ...rulesFile, protectedPaths: [...rulesFile.protectedPaths, HOST_FILE] }
    await writeFile(base.rulesPath, JSON.stringify(masked))
    const f = { ...base, digest: rulesFileDigest(masked) }
    // The command splits the host file's name with a substitution the static screen cannot judge, so the sandbox,
    // not the screen, must hide it.
    const verdict = await ask(f, "Bash", {
      command: `cat /etc/host$(echo ${HOST_FILE_ENDING}); echo ran`,
    })
    expect(verdict.decision).toBe("allow")
    expect(String(verdict.input?.command)).toContain(
      bySandbox(`'--ro-bind' '/dev/null' '${HOST_FILE}'`, `(subpath "${HOST_FILE}")`),
    )
    const child = Bun.spawn([BASH_PROGRAM, "-c", String(verdict.input?.command)], {
      cwd: f.checkout,
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    // The masked file reads as empty under bubblewrap and is refused under Seatbelt, so the only output is the echo.
    expect(stdout).toBe("ran\n")
  })
  test("a Bash write into the main working tree is refused by the sandbox, and the tree is unchanged", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const mainFile = join(f.confinement.repository, "README.md")
    const run = await runBash(f, `printf changed > ${mainFile}; echo ran`)
    expect(run.stderr).toContain(READ_ONLY)
    expect(run.stdout).toBe("ran\n")
    expect(await readFile(mainFile, "utf8")).toBe("fixture\n")
  })
  test("an untracked file the role writes into the main working tree is not created", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const created = join(f.confinement.repository, "created.txt")
    const run = await runBash(f, `printf new > ${created}; echo ran`)
    expect(run.stderr).toContain(READ_ONLY)
    expect(run.stdout).toBe("ran\n")
    expect(existsSync(created)).toBe(false)
  })
})

describe.skipIf(!BUBBLEWRAP)("under bubblewrap, group 2", () => {
  test("a write into a main working tree that was dirty beforehand is refused and the user's edit is kept", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const mainFile = join(f.confinement.repository, "README.md")
    const created = join(f.confinement.repository, "created.txt")
    await writeFile(mainFile, "edited by the user\n")
    const run = await runBash(f, `printf new > ${created}`)
    expect(run.stderr).toContain(READ_ONLY)
    expect(existsSync(created)).toBe(false)
    expect(await readFile(mainFile, "utf8")).toBe("edited by the user\n")
  })
  test("a background process the role starts cannot write the main working tree after its command returns", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const late = join(f.confinement.repository, "late.txt")
    const marker = `makina-background-${randomUUID()}`
    const run = await runBash(
      f,
      `: ${marker}; (sleep ${BACKGROUND_DELAY_SECONDS}; echo late > ${late}) > /dev/null 2>&1 & echo ran`,
    )
    expect(run.code).toBe(0)
    expect(run.stdout).toBe("ran\n")
    expect(await pollUntil(() => noProcessCarries(marker), WRITER_END_POLL)).toBe(true)
    expect(existsSync(late)).toBe(false)
  })
  test("a Bash call that writes nothing outside its checkout still returns its output", async () => {
    const f = await fixture(implementingArchitectRules())
    const run = await runBash(f, "printf ok")
    expect(run.code).toBe(0)
    expect(run.stdout).toBe("ok")
    expect(run.stderr).toBe("")
  })
})

describe.skipIf(!BUBBLEWRAP)("under bubblewrap, group 3", () => {
  test("a role's commit into the main working tree is refused by the sandbox, and the main HEAD does not move", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const { repository } = f.confinement
    const headBefore = (await gitOk(repository, ["rev-parse", "HEAD"])).trim()
    const commit = `git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false -C ${repository} commit -q --allow-empty -m 'chore: role commit'`
    const run = await runBash(f, `${commit}; echo ran`)
    expect(run.code).toBe(0)
    expect(run.stdout).toBe("ran\n")
    expect((await gitOk(repository, ["rev-parse", "HEAD"])).trim()).toBe(headBefore)
  })
  test("a role's HEAD move onto another branch in the main working tree is refused by the sandbox", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    const { repository } = f.confinement
    const git = `git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false -C ${repository}`
    await runBash(f, `${git} checkout -q -b role-branch; echo ran`)
    expect((await gitOk(repository, ["branch", "--list", "role-branch"])).trim()).toBe("")
  })
  test("a command keeps the shell's stdin, so it reads the input it was given", async () => {
    const f = await fixture(implementingArchitectRules())
    const out = join(f.checkout, "stdin.txt")
    const verdict = await ask(f, "Bash", { command: `read -r line; echo "got:$line" > ${out}` })
    expect(verdict.decision).toBe("allow")
    const child = Bun.spawn([BASH_PROGRAM, "-c", String(verdict.input?.command)], {
      cwd: f.checkout,
      stdin: new Blob(["typed-input\n"]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    expect(stderr).toBe("")
    expect(await readFile(out, "utf8")).toBe("got:typed-input\n")
  })
})

describe.skipIf(!BUBBLEWRAP)("under bubblewrap, group 4", () => {
  test("a role's shell sees only its own processes: another process is absent from its /proc", async () => {
    const f = await fixture(implementingArchitectRules())
    const other = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" })
    try {
      const run = await runBash(
        f,
        bySandbox(
          `test -e /proc/${other.pid} && echo visible || echo hidden; ls /proc | grep -c '^[0-9]'`,
          // Seatbelt has no namespace: the other process cannot be signalled and the process list is refused whole.
          `kill -0 ${other.pid} 2>/dev/null && echo visible || echo hidden; pgrep . 2>/dev/null | grep -c '^[0-9]'`,
        ),
      )
      const [visibility, count] = run.stdout.trim().split("\n")
      expect(visibility).toBe("hidden")
      // Its own shell and the commands it starts are the only processes the namespace holds.
      expect(Number(count)).toBeLessThan(10)
    } finally {
      other.kill()
      await other.exited
    }
  })
  test(
    "interrupting the shell stops the command it started before it can write",
    async () => {
      const f = await fixture(implementingArchitectRules())
      expect(await wroteAfterSignal(f, "interrupted.txt", "SIGTERM")).toBe(false)
    },
    SIGNALLED_SHELL_TEST_MS,
  )
  test(
    "a shell killed outright takes its command down with it",
    async () => {
      const f = await fixture(implementingArchitectRules())
      expect(await wroteAfterSignal(f, "killed.txt", "SIGKILL")).toBe(false)
    },
    SIGNALLED_SHELL_TEST_MS,
  )
})

describe.skipIf(!BUBBLEWRAP)("under bubblewrap, protected state is masked", () => {
  test("a role's shell reads neither its rules file nor the plugin's code, though the static screen cannot name them", async () => {
    const f = await fixture(PLAIN_SHELL_RULES)
    // Each path is written reversed and reversed again by `rev` at run time, so the static screen finds no path in the
    // command text; only the sandbox's masks can hide the files.
    const rules = await runBash(f, `cat "$(echo '${reversed(f.rulesPath)}' | rev)"; echo done`)
    expect(rules.stdout).toBe("done\n")
    expect(rules.stderr).toContain(
      bySandbox("No such file or directory", "Operation not permitted"),
    )
    const code = await runBash(
      f,
      `cat "$(echo '${reversed(join(PLUGIN_CODE_ROOT, "package.json"))}' | rev)"; echo done`,
    )
    expect(code.stdout).toBe("done\n")
    expect(code.stderr).toContain(bySandbox("No such file or directory", "Operation not permitted"))
  })
})
