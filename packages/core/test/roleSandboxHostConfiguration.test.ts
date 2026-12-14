/**
 * No role's shell creates, changes, removes or renames host configuration in its checkout (hostConfigurationPaths.ts):
 * Seatbelt refuses every path with a declared name inside a writable tree, whether or not it exists, and bubblewrap
 * holds read-only the names that exist at the checkout's root.
 */
import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import {
  caseFoldedSubpathPattern,
  HOST_CONFIGURATION_NAMES,
  hostConfigurationPattern,
} from "../src/hostConfigurationPaths.ts"
import { type Confinement, roleConfinement, sandboxAvailable } from "../src/roleConfinement.ts"
import { bubblewrapConfinedCommand } from "../src/roleSandboxBubblewrap.ts"
import { roleSeatbeltProfile, seatbeltProbeCommand } from "../src/roleSandboxSeatbelt.ts"
import { runShell } from "../src/runShell.ts"
import { seatbeltProfile } from "../src/seatbeltProfile.ts"
import {
  attempt,
  attempts,
  linkedCheckout,
  porcelain,
  treeOf,
  VIEWS,
} from "./hostConfigurationFixture.ts"
import { SEATBELT } from "./sandboxMechanism.ts"

/** A linked role: its checkout inside the repository, its own Git directory inside the shared one. */
const LINKED: Confinement = {
  checkout: "/repo/.makina/checkout",
  repository: "/repo",
  gitDirectory: "/repo/.git/wt",
  commonDirectory: "/repo/.git",
}

/** The profile rule that refuses the declared names inside each of `roots`, as a role's profile spells it. */
function nameRule(...roots: string[]): string {
  return `(deny file-write* ${roots.map((root) => `(regex #"${hostConfigurationPattern(root)}")`).join(" ")})`
}

test("a Seatbelt profile refuses the declared names inside the checkout while allowing build/scratch roots, and emits case-folded Git hold patterns", () => {
  const scope = {
    hidden: [],
    writable: ["/build"],
    held: ["/build/bin"],
    scratch: "/build/tmp",
    masks: [{ path: "/build/state", kind: "directory" as const }],
  }
  const profile = roleSeatbeltProfile(LINKED, scope, "/Users/u")
  const rule = nameRule("/repo/.makina/checkout")
  expect(profile).toContain(`(deny file-write-unlink (literal "/repo/.makina/checkout") `)
  expect(profile).toContain(rule)
  expect(profile).not.toContain(nameRule("/build"))
  expect(profile).not.toContain(nameRule("/build/tmp"))
  expect(profile).toContain(`(regex #"${caseFoldedSubpathPattern(LINKED.checkout, ".git")}")`)
  expect(profile.indexOf(rule)).toBeGreaterThan(profile.indexOf("(deny file-write-unlink"))
  const hidden = roleSeatbeltProfile(LINKED, { ...scope, hidden: ["/Users"] }, "/Users/u")
  expect(hidden).toContain(rule)
})

test("a Seatbelt profile with no writable tree refuses no name, and the probe's view holds the rule too", () => {
  expect(seatbeltProfile({ hidden: [], exposed: [], writes: [], masks: [] })).not.toContain(
    "(deny file-write* (regex",
  )
  expect(seatbeltProbeCommand()).toContain(nameRule("/private/var/empty"))
})

/** The bubblewrap words binding `path` onto itself, read-only, when it exists. */
function readOnlyWherePresent(path: string): string {
  return `'--ro-bind-try' '${path}' '${path}'`
}

test("bubblewrap holds read-only each declared name at its checkout's root, where it exists, after the binds that make the checkout writable, in the list's order", () => {
  const held = HOST_CONFIGURATION_NAMES.map((name) =>
    readOnlyWherePresent(`${LINKED.checkout}/${name}`),
  )
  const command = bubblewrapConfinedCommand("true", BASH_PROGRAM, LINKED, {
    writable: ["/build"],
  })
  expect(command).toContain(
    `'--bind' '/build' '/build' '--ro-bind' '${LINKED.checkout}/.git' '${LINKED.checkout}/.git' '--ro-bind' '/repo/.git/wt/commondir' '/repo/.git/wt/commondir' '--ro-bind' '/repo/.git/wt/config.worktree' '/repo/.git/wt/config.worktree' ${readOnlyWherePresent("/repo/.git/wt/info/sparse-checkout")} ${held.join(" ")} --die-with-parent`,
  )
})

const SANDBOXED = await sandboxAvailable(process.cwd())

/** What a role's shell tries on the `.claude` directory and the `opencode.json` file its checkout already holds. */
const HELD: ReadonlyArray<readonly [string, string]> = [
  ["remove file", "rm opencode.json"],
  ["remove directory", "rm -rf .claude"],
  ["remove inside", "rm .claude/settings.json"],
  ["append", "echo x >> opencode.json"],
  ["rewrite", "echo x > .claude/settings.json"],
  ["move file away", "mv opencode.json moved.json"],
  ["move directory away", "mv .claude moved-claude"],
  ["move onto file", "mv other.txt opencode.json"],
  ["move onto directory", "mv other.txt .claude/other.txt"],
  ["change file mode", "chmod 600 opencode.json"],
  ["change directory mode", "chmod -R 777 .claude"],
  ["create inside", "echo x > .claude/settings.local.json"],
  ["make inside", "mkdir .claude/agents"],
]

describe.skipIf(!SANDBOXED)("host configuration that exists before a role's shell starts", () => {
  test.each(VIEWS)(
    "on the %s view, the shell reads it but cannot remove, rewrite, move, change or add to it",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      await mkdir(join(checkout, ".claude"))
      await writeFile(join(checkout, ".claude", "settings.json"), '{"a":1}\n')
      await writeFile(join(checkout, "opencode.json"), '{"b":2}\n')
      await writeFile(join(checkout, "other.txt"), "other\n")
      const confinement = await roleConfinement(checkout)
      const before = await treeOf(checkout)
      const status = await porcelain(checkout)
      const script = [
        attempt("read file", "cat opencode.json"),
        attempt("read directory", "cat .claude/settings.json"),
        ...HELD.map(([label, command]) => attempt(label, command)),
        attempt("allowed", "echo x > src/a.ts"),
      ].join("; ")
      const run = await runShell(checkout, build(script, confinement))
      expect(attempts(run.output)).toEqual([
        "read file: written",
        "read directory: written",
        ...HELD.map(([label]) => `${label}: refused`),
        "allowed: written",
      ])
      expect(await readFile(join(checkout, "opencode.json"), "utf8")).toBe('{"b":2}\n')
      expect(await readFile(join(checkout, ".claude", "settings.json"), "utf8")).toBe('{"a":1}\n')
      expect(await treeOf(checkout)).toEqual(before)
      expect((await porcelain(checkout)).replace(" M src/a.ts\n", "")).toBe(status)
    },
  )
})

describe.skipIf(!SANDBOXED)("what a role's shell may still write in its checkout", () => {
  test.each(VIEWS)(
    "on the %s view, it writes sources, instruction documents, plugin files and names that only contain a declared one, and reads them",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      const confinement = await roleConfinement(checkout)
      const names = [
        "src/a.ts",
        "AGENTS.md",
        "CLAUDE.md",
        ".claude-plugin/plugin.json",
        "src/opencode.json.ts",
        "notes/claude/settings.json",
        "opencode.json.bak",
        ".claudeignore",
        "notes/mcp.json",
      ]
      const script = names
        .map((name) =>
          attempt(name, `echo changed > ${shellQuote(name)} && cat ${shellQuote(name)}`),
        )
        .join("; ")
      const run = await runShell(checkout, build(script, confinement))
      expect(attempts(run.output)).toEqual(names.map((name) => `${name}: written`))
    },
  )
})

/** `name` with its first `letter` spelled `form`, as a file system that folds case reads it. */
function spelled(name: string, letter: string, form: string): string {
  return name.replace(letter, () => form)
}

/** A program of the test host that writes `path` as an interpreter would, not as the shell does. */
function interpreterWrite(path: string): string {
  return `${shellQuote(process.execPath)} -e "require('node:fs').writeFileSync('${path}','')"`
}

/** What a role's shell tries on host configuration that does not exist, each by one means. */
const MAKING: ReadonlyArray<readonly [string, string]> = [
  ["directory", "mkdir .opencode"],
  ["file", ": > opencode.json"],
  ["other case", "touch OPENCODE.JSONC"],
  ["nested directory", "mkdir -p sub/.claude"],
  ["nested file", ": > sub/dir/.mcp.json"],
  ["link", "ln -s /tmp .agents"],
  ["moved file", "mv README.md .worktreeinclude"],
  ["moved directory", "mv somedir .opencode"],
  ["copied", "cp README.md .claude"],
  ["interpreter", interpreterWrite("opencode.json")],
  ["long s", `: > ${shellQuote(spelled(".agents", "s", "ſ"))}`],
  ["Kelvin sign", `: > ${shellQuote(spelled(".worktreeinclude", "k", "K"))}`],
  ["dotless i", `: > ${shellQuote(spelled(".worktreeinclude", "i", "ı"))}`],
]

describe.skipIf(!SEATBELT)("host configuration that does not exist yet, under Seatbelt", () => {
  test.each(VIEWS)(
    "on the %s view, the shell makes none of it at any depth, by any means, in any spelling",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      const confinement = await roleConfinement(checkout)
      const script = [
        ...MAKING.map(([label, command]) => attempt(label, command)),
        attempt("control", interpreterWrite("src/b.ts")),
      ].join("; ")
      const run = await runShell(checkout, build(script, confinement))
      expect(attempts(run.output)).toEqual([
        ...MAKING.map(([label]) => `${label}: refused`),
        "control: written",
      ])
      expect(await porcelain(checkout)).toBe("?? src/b.ts\n")
    },
  )
})
