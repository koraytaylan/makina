/** No role writes the files that decide which Git configuration the host's Git reads in its checkout. */
import { describe, expect, test } from "bun:test"
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import { lstatIfPresent, unlessMissing } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  confinedCommand,
  confinedWriteRefusal,
  roleConfinement,
  sandboxAvailable,
} from "../src/roleConfinement.ts"
import { roleSeatbeltProfile } from "../src/roleSandboxSeatbelt.ts"
import { runShell } from "../src/runShell.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"
import { bySandbox } from "./sandboxMechanism.ts"

const scratch = scratchDirectories("makina-role-git-files-")

/** A repository with one commit, a linked checkout of it, and a program that records each of its runs. */
async function linkedCheckout() {
  const base = await realpath(await scratch())
  const root = join(base, "repository")
  const checkout = join(base, "checkout")
  const record = join(base, "ran")
  const program = join(base, "program.sh")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  await gitOk(root, ["worktree", "add", "-q", "-b", "task", checkout])
  await writeFile(program, `#!/bin/sh\necho "$1" >> '${record}'\nexit 0\n`, {
    mode: EXECUTABLE_MODE,
  })
  const ran = async () => (await unlessMissing(readFile(record, "utf8"), "")).trim()
  return { root, checkout, program, ran }
}

/** A worktree configuration a person wrote, which no confinement replaces. */
const OWN_CONFIGURATION = "# kept\n"

/** The shell words that mark every file for a filter, then name `program` as that filter in `scope`'s configuration. */
function filterConfigured(scope: string, program: string): string {
  return `printf '* filter=marked\\n' > .gitattributes && git config ${scope} filter.marked.clean '${program} clean'`
}

/** A shell line that prints `<label>: written` when `command` succeeds and `<label>: refused` when it fails. */
function attempt(label: string, command: string): string {
  return `( ${command} ) >/dev/null 2>&1 && echo "${label}: written" || echo "${label}: refused"`
}

/** The lines of `output` that an {@link attempt} printed, in order. */
function attempts(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => line.endsWith(": written") || line.endsWith(": refused"))
}

test("a linked checkout's Git directory is given an empty worktree configuration file, and one it has is kept", async () => {
  const { root, checkout } = await linkedCheckout()
  const { gitDirectory } = await roleConfinement(checkout)
  const file = join(gitDirectory, "config.worktree")
  expect(await readFile(file, "utf8")).toBe("")
  await writeFile(file, OWN_CONFIGURATION)
  await roleConfinement(checkout)
  expect(await readFile(file, "utf8")).toBe(OWN_CONFIGURATION)
  await roleConfinement(root)
  expect(await lstatIfPresent(join(root, ".git", "config.worktree"))).toBeUndefined()
})

test("a file tool's write of a linked checkout's own Git entry is refused, and a write beside it is not", async () => {
  const { checkout } = await linkedCheckout()
  const confinement = await roleConfinement(checkout)
  const refusal = `refused: .git decides which Git configuration is read in your checkout ${confinement.checkout}`
  const judged = (path: string) => confinedWriteRefusal(path, confinement.checkout, confinement)
  expect(await judged(".git")).toContain(refusal)
  expect(await judged(join(checkout, "sub", "..", ".git"))).toContain(
    "decides which Git configuration is read in your checkout",
  )
  expect(await judged(".gitignore")).toBeUndefined()
  expect(await judged(join("vendor", ".git", "config"))).toBeUndefined()
})

/** Whether no rule that allows a write follows the first occurrence of `deny` in `profile`: the last matching rule wins. */
function noAllowAfterFirstDeny(profile: string, deny: string): boolean {
  const first = profile.indexOf(deny)
  return first >= 0 && !profile.slice(first).includes("(allow file-write*")
}

test("a Seatbelt profile denies a linked role its Git entry, commondir and worktree configuration, and a main working tree's role the shared config, commondir, worktree configuration and hooks, after every rule that allows their trees", () => {
  const confinement = {
    checkout: "/repo/checkout",
    repository: "/repo",
    gitDirectory: "/repo/.git/worktrees/task",
    commonDirectory: "/repo/.git",
  }
  const profile = roleSeatbeltProfile(
    confinement,
    { hidden: [], writable: ["/repo/.git/worktrees/task/build"] },
    "/Users/someone",
  )
  expect(profile).toContain(
    [
      '(allow file-write* (subpath "/repo/.git/worktrees/task/build"))',
      '(deny file-write* (subpath "/repo/checkout/.git"))',
      '(deny file-write* (subpath "/repo/.git/worktrees/task/commondir"))',
      '(deny file-write* (subpath "/repo/.git/worktrees/task/config.worktree"))',
      '(deny file-write* (subpath "/repo/.git/worktrees/task/info/sparse-checkout"))',
      '(deny file-write-unlink (literal "/repo/checkout") (literal "/repo/.git/worktrees/task")',
    ].join(" "),
  )
  expect(noAllowAfterFirstDeny(profile, '(deny file-write* (subpath "/repo/checkout/.git"))')).toBe(
    true,
  )
  const main = roleSeatbeltProfile(
    { ...confinement, checkout: "/repo", gitDirectory: "/repo/.git" },
    { hidden: [], writable: [] },
    "/Users/someone",
  )
  expect(main).toContain(
    [
      '(allow file-write* (subpath "/repo"))',
      '(deny file-write* (subpath "/repo/.git/config"))',
      '(deny file-write* (subpath "/repo/.git/commondir"))',
      '(deny file-write* (subpath "/repo/.git/config.worktree"))',
      '(deny file-write* (subpath "/repo/.git/hooks"))',
      '(deny file-write-unlink (literal "/repo") (literal "/repo/.git"))',
    ].join(" "),
  )
  expect(noAllowAfterFirstDeny(main, '(deny file-write* (subpath "/repo/.git/config"))')).toBe(true)
})

const SANDBOXED = await sandboxAvailable(process.cwd())

describe.skipIf(!SANDBOXED)("a linked role's shell in the real sandbox", () => {
  test("it reads Git in its checkout but cannot write, replace, move or remove its Git entry, its commondir or its worktree configuration", async () => {
    const { root, checkout, program, ran } = await linkedCheckout()
    await gitOk(root, ["config", "extensions.worktreeConfig", "true"])
    const confinement = await roleConfinement(checkout)
    const file = (name: string) => shellQuote(join(confinement.gitDirectory, name))
    const replaced = (name: string) =>
      `printf x > ${file("new")} && mv ${file("new")} ${file(name)}`
    const script = [
      attempt("status", "echo edited > tracked.txt && git status --short"),
      attempt("worktree configuration", filterConfigured("--worktree", program)),
      attempt("worktree configuration replaced", replaced("config.worktree")),
      attempt("worktree configuration removed", `rm ${file("config.worktree")}`),
      attempt("commondir", `printf '%s\\n' "$PWD/fake" > ${file("commondir")}`),
      attempt("commondir replaced", replaced("commondir")),
      attempt("Git entry", "cat .git > copy && cat copy > .git"),
      attempt("Git entry replaced", "cp .git copy && mv copy .git"),
      attempt("Git entry moved", "mv .git moved"),
      attempt("Git entry removed", "rm .git"),
    ].join("; ")
    const run = await runShell(checkout, confinedCommand(script, BASH_PROGRAM, confinement))
    expect(attempts(run.output)).toEqual([
      "status: written",
      "worktree configuration: refused",
      "worktree configuration replaced: refused",
      "worktree configuration removed: refused",
      "commondir: refused",
      "commondir replaced: refused",
      "Git entry: refused",
      "Git entry replaced: refused",
      "Git entry moved: refused",
      "Git entry removed: refused",
    ])
    expect(await readFile(join(confinement.gitDirectory, "config.worktree"), "utf8")).toBe("")
    expect(await readFile(join(confinement.gitDirectory, "commondir"), "utf8")).toBe("../..\n")
    expect(await statusClean(checkout)).toBe(false)
    expect(await ran()).toBe("")
  })
})

/** Where a run keeps a task's checkout inside the main working tree (taskWorktreePath in checkpoint.ts). */
const TASK_CHECKOUT = join(".makina", "factory", "plan", "wt", "task")

/** What a main working tree's role tries in `root`, whose shared Git directory holds a `pre-push` hook. */
function mainRoleScript(root: string, program: string): string {
  const config = shellQuote(join(root, ".git", "config"))
  const hooks = join(root, ".git", "hooks")
  return [
    attempt("commit", "echo edited > tracked.txt && git commit -q -am 'role: work'"),
    attempt(
      "commit in a task's checkout",
      `cd ${shellQuote(TASK_CHECKOUT)} && echo proof > tracked.txt && git commit -q -am 'role: proof'`,
    ),
    attempt("config", filterConfigured("--local", program)),
    attempt("config appended", `printf '\\n' >> ${config}`),
    attempt("config replaced", `cp ${config} copy && mv copy ${config}`),
    attempt("hook", `printf '#!/bin/sh\\n' > ${shellQuote(join(hooks, "pre-commit"))}`),
    attempt("hook rewritten", `printf x >> ${shellQuote(join(hooks, "pre-push"))}`),
    attempt("hooks moved", `mv ${shellQuote(hooks)} ${shellQuote(`${hooks}.away`)}`),
    attempt("Git directory moved", "mv .git moved"),
  ].join("; ")
}

describe.skipIf(!SANDBOXED)("a main working tree's role's shell in the real sandbox", () => {
  test("it commits, there and in a task's checkout inside it, but cannot write or replace the shared config or hooks, or move the Git directory away", async () => {
    const { root, program, ran } = await linkedCheckout()
    await gitOk(root, ["worktree", "add", "-q", "-b", "proof", join(root, TASK_CHECKOUT)])
    const hook = join(root, ".git", "hooks", "pre-push")
    await mkdir(join(root, ".git", "hooks"), { recursive: true })
    await writeFile(hook, "#!/bin/sh\n", { mode: EXECUTABLE_MODE })
    const confinement = await roleConfinement(root)
    const config = join(root, ".git", "config")
    const before = await readFile(config, "utf8")
    const script = mainRoleScript(root, program)
    const run = await runShell(root, confinedCommand(script, BASH_PROGRAM, confinement))
    expect(attempts(run.output)).toEqual([
      "commit: written",
      "commit in a task's checkout: written",
      "config: refused",
      "config appended: refused",
      "config replaced: refused",
      "hook: refused",
      "hook rewritten: refused",
      "hooks moved: refused",
      "Git directory moved: refused",
    ])
    expect(await readFile(config, "utf8")).toBe(before)
    expect(await readFile(hook, "utf8")).toBe("#!/bin/sh\n")
    expect(await gitOk(join(root, TASK_CHECKOUT), ["log", "-1", "--format=%s"])).toBe(
      "role: proof\n",
    )
    expect(await statusClean(root)).toBe(false)
    expect(await ran()).toBe("")
  })
})

describe.skipIf(!SANDBOXED)(
  "what a main working tree's shared Git directory does not hold yet",
  () => {
    test("is refused by Seatbelt, which names a path, and made under bubblewrap, which binds only what exists", async () => {
      const { root } = await linkedCheckout()
      const shared = join(root, ".git")
      await rm(join(shared, "hooks"), { recursive: true, force: true })
      const confinement = await roleConfinement(root)
      const script = [
        // A commondir naming the directory itself leaves Git reading the same repository.
        attempt("commondir", `printf '.\\n' > ${shellQuote(join(shared, "commondir"))}`),
        attempt(
          "worktree configuration",
          `printf '' > ${shellQuote(join(shared, "config.worktree"))}`,
        ),
        attempt("hooks", `mkdir ${shellQuote(join(shared, "hooks"))}`),
      ].join("; ")
      const run = await runShell(root, confinedCommand(script, BASH_PROGRAM, confinement))
      const outcome = bySandbox("written", "refused")
      expect(attempts(run.output)).toEqual([
        `commondir: ${outcome}`,
        `worktree configuration: ${outcome}`,
        `hooks: ${outcome}`,
      ])
    })
  },
)
