/** A repository and a linked checkout of it, and what a role's shell does in them, for the host configuration suites. */
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { BASH_PROGRAM } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { type Confinement, checkoutOnlyCommand, confinedCommand } from "../src/roleConfinement.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-host-configuration-")

/** The files a checkout starts with: each is a name the sandbox must not hold, though it looks like one. */
export const BASE_FILES: ReadonlyArray<readonly [string, string]> = [
  ["README.md", "readme\n"],
  ["somedir/x.txt", "x\n"],
  ["AGENTS.md", "agents\n"],
  ["CLAUDE.md", "claude\n"],
  ["src/a.ts", "a\n"],
  [".claude-plugin/plugin.json", "{}\n"],
  ["src/opencode.json.ts", "o\n"],
  ["notes/claude/settings.json", "{}\n"],
  ["sub/dir/keep.txt", "k\n"],
]

/** A repository with one commit of {@link BASE_FILES} and a linked checkout of it. */
export async function linkedCheckout() {
  const base = await realpath(await scratch())
  const root = join(base, "repository")
  const checkout = join(base, "checkout")
  await mkdir(root)
  await initTestRepository(root)
  await Promise.all(
    BASE_FILES.map(async ([name, content]) => {
      await mkdir(dirname(join(root, name)), { recursive: true })
      await writeFile(join(root, name), content)
    }),
  )
  await commitAll(root, "test: base")
  await gitOk(root, ["worktree", "add", "-q", "-b", "task", checkout])
  return { root, checkout }
}

/** A shell line that prints `<label>: written` when `command` succeeds and `<label>: refused` when it fails. */
export function attempt(label: string, command: string): string {
  return `( ${command} ) >/dev/null 2>&1 && echo "${label}: written" || echo "${label}: refused"`
}

/** The lines of `output` that an {@link attempt} printed, in order. */
export function attempts(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => line.endsWith(": written") || line.endsWith(": refused"))
}

/** The checkout's regular files and directories, by path below it and without Git's own entry: what a role left. */
export async function treeOf(checkout: string): Promise<string[]> {
  const entries = await readdir(checkout, { recursive: true, withFileTypes: true })
  return entries
    .map((entry) => join(entry.parentPath, entry.name).slice(checkout.length + 1))
    .filter((path) => path !== ".git")
    .sort()
}

/** The short Git status of `checkout`, which shows every untracked name and change. */
export function porcelain(checkout: string): Promise<string> {
  return gitOk(checkout, ["status", "--porcelain", "--untracked-files=all"])
}

/** The two views a role's shell runs in, each as a command builder over the same checkout. */
export const VIEWS: ReadonlyArray<
  readonly [string, (command: string, confinement: Confinement) => string]
> = [
  ["plain", (command, confinement) => confinedCommand(command, BASH_PROGRAM, confinement)],
  [
    "checkout-only",
    (command, confinement) =>
      checkoutOnlyCommand(command, BASH_PROGRAM, confinement, { hidden: [], writable: [] }),
  ],
]

/**
 * A linked checkout of the fixture repository with a sparse checkout in force, which keeps `src` and `notes`
 * (`git sparse-checkout set`, made by the host's own Git outside any sandbox), and the path of its patterns file
 * in the checkout's own Git directory.
 */
export async function sparseCheckout() {
  const fixture = await linkedCheckout()
  await gitOk(fixture.checkout, ["sparse-checkout", "set", "--no-cone", "/src/", "/notes/"])
  const gitDirectory = (await gitOk(fixture.checkout, ["rev-parse", "--absolute-git-dir"])).trim()
  return {
    ...fixture,
    gitDirectory,
    patterns: join(await realpath(gitDirectory), "info", "sparse-checkout"),
  }
}
