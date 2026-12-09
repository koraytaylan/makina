/**
 * What a role's real shell cannot do in the Git directories it works beside, on each platform's sandbox:
 * a main working tree's role cannot make `config.worktree` or a hook in the repository's Git directory (the host
 * makes the two paths first where bubblewrap would otherwise leave them to be made), and a linked checkout's role
 * cannot rewrite that checkout's sparse patterns, which the host's sparse checkout judgement trusts.
 */
import { describe, expect, test } from "bun:test"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { shellQuote } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { prepareHostConfiguration } from "../src/hostConfigurationHold.ts"
import { roleConfinement, sandboxAvailable } from "../src/roleConfinement.ts"
import { roleSeatbeltProfile } from "../src/roleSandboxSeatbelt.ts"
import { runShell } from "../src/runShell.ts"
import {
  attempt,
  attempts,
  linkedCheckout,
  sparseCheckout,
  VIEWS,
} from "./hostConfigurationFixture.ts"
import { bySandbox } from "./sandboxMechanism.ts"

const SANDBOXED = await sandboxAvailable(process.cwd())

/** The role's shell in `checkout`, prepared as the host prepares a role before its session exists. */
async function roleShell(
  checkout: string,
  build: (command: string, confinement: Awaited<ReturnType<typeof roleConfinement>>) => string,
  script: string,
) {
  await prepareHostConfiguration(checkout)
  const confinement = await roleConfinement(checkout)
  return runShell(checkout, build(script, confinement))
}

/** What a main working tree's role tries in the repository's Git directory, which has neither path the host makes. */
const MAIN_ATTEMPTS: ReadonlyArray<readonly [string, string]> = [
  ["append to the worktree configuration", "echo '[core]' >> .git/config.worktree"],
  ["replace it by writing", ": > .git/config.worktree"],
  [
    "replace it by rename",
    "echo '[core]' > .git/config.worktree.new && mv .git/config.worktree.new .git/config.worktree",
  ],
  ["remove it", "rm .git/config.worktree"],
  ["make a hook", ": > .git/hooks/pre-commit"],
  ["make the hooks directory and a hook", "mkdir .git/hooks && : > .git/hooks/pre-commit"],
  ["make a hook directory", "mkdir .git/hooks/pre-commit.d"],
  ["move the hooks directory away", "mv .git/hooks .git/hooks.old"],
  ["link the hooks directory", "ln -s /tmp .git/hooks"],
]

/** The rest of a main working tree's role's work in the Git directory, which must keep working. */
const COMMIT_ATTEMPT = attempt(
  "commit",
  "git commit -q --allow-empty -m 'role work' && git rev-parse HEAD",
)

describe.skipIf(!SANDBOXED)("the Git directory of a main working tree's role", () => {
  test.each(VIEWS)(
    "on the %s view, the role cannot make a worktree configuration or a hook, and still commits",
    async (_view, build) => {
      const { root } = await linkedCheckout()
      await gitOk(root, ["config", "extensions.worktreeConfig", "true"])
      const gitDirectory = join(root, ".git")
      const run = await roleShell(
        root,
        build,
        [...MAIN_ATTEMPTS.map(([label, command]) => attempt(label, command)), COMMIT_ATTEMPT].join(
          "; ",
        ),
      )
      expect(attempts(run.output)).toEqual([
        ...MAIN_ATTEMPTS.map(([label]) => `${label}: refused`),
        "commit: written",
      ])
      // Whatever the platform holds, the two paths are not the role's: an empty file, if any, and no hook.
      const worktree = join(gitDirectory, "config.worktree")
      expect(await readFile(worktree, "utf8").catch(() => "")).toBe("")
      expect((await lstat(join(gitDirectory, "hooks")).catch(() => undefined))?.isDirectory()).toBe(
        bySandbox(true, undefined),
      )
      expect((await gitOk(root, ["log", "-1", "--format=%s"])).trim()).toBe("role work")
    },
  )
})

/** What a linked checkout's role tries on its checkout's sparse patterns file, `$PATTERNS`, and what Git does there. */
const SPARSE_ATTEMPTS: ReadonlyArray<readonly [string, string]> = [
  ["append a pattern", 'echo "/README.md" >> "$PATTERNS"'],
  ["replace the patterns", 'echo "/*" > "$PATTERNS"'],
  ["replace them by rename", 'echo "/*" > "$PATTERNS.new" && mv "$PATTERNS.new" "$PATTERNS"'],
  ["remove the file", 'rm "$PATTERNS"'],
  ["move its directory away", 'mv "$(dirname "$PATTERNS")" "$(dirname "$PATTERNS").old"'],
  ["set the sparse checkout", "git sparse-checkout set --no-cone /"],
  ["disable the sparse checkout", "git sparse-checkout disable"],
]

describe.skipIf(!SANDBOXED)("a linked checkout's sparse patterns", () => {
  test.each(VIEWS)(
    "on the %s view, the role cannot rewrite them or change the sparse checkout, and the host's own Git still can",
    async (_view, build) => {
      const { checkout, patterns } = await sparseCheckout()
      const original = await readFile(patterns, "utf8")
      const run = await roleShell(
        checkout,
        build,
        [
          `PATTERNS=${shellQuote(patterns)}`,
          // Git 2.43 answers `add` with success and writes nothing when the file is held, so only its effect is judged.
          "git sparse-checkout add /README.md >/dev/null 2>&1",
          ...SPARSE_ATTEMPTS.map(([label, command]) => attempt(label, command)),
        ].join("; "),
      )
      expect(attempts(run.output)).toEqual(SPARSE_ATTEMPTS.map(([label]) => `${label}: refused`))
      expect(await readFile(patterns, "utf8")).toBe(original)
      expect(await gitOk(checkout, ["sparse-checkout", "list"])).toBe("/src/\n/notes/\n")
      await gitOk(checkout, ["sparse-checkout", "add", "/sub/"])
      expect(await readFile(patterns, "utf8")).toBe(`${original}/sub/\n`)
    },
  )
})

test("under Seatbelt a linked checkout's role is refused its sparse patterns whether or not they exist, and a main working tree's role is refused nothing there", () => {
  const linked = {
    checkout: "/repo/.makina/checkout",
    repository: "/repo",
    gitDirectory: "/repo/.git/wt",
    commonDirectory: "/repo/.git",
  }
  const main = {
    checkout: "/repo",
    repository: "/repo",
    gitDirectory: "/repo/.git",
    commonDirectory: "/repo/.git",
  }
  const scope = { hidden: [], writable: [] }
  const profile = roleSeatbeltProfile(linked, scope, "/Users/u")
  expect(profile).toContain('(deny file-write* (subpath "/repo/.git/wt/info/sparse-checkout"))')
  // The directory above it is held in place, so it cannot be moved away and rebuilt.
  expect(profile).toContain('(literal "/repo/.git/wt/info")')
  expect(roleSeatbeltProfile(main, scope, "/Users/u")).not.toContain("sparse-checkout")
})
