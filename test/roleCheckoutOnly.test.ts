import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import process from "node:process"
import { BASH_PROGRAM } from "../src/execution.ts"
import { developerRules, implementingArchitectRules, reviewerRules } from "../src/factoryContext.ts"
import { commitAll, gitOk } from "../src/git.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import {
  CHECKOUT_ONLY_RULE,
  CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY,
  CLAUDE_HOME_DIRECTORY,
  checkoutOnlyRefusal,
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  globStaticDirectory,
} from "../src/roleCheckoutOnly.ts"
import {
  checkoutOnlyCommand,
  type Confinement,
  roleConfinement,
  type SandboxProbe,
} from "../src/roleConfinement.ts"
import type { Plan } from "../src/types.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
import { CHECKOUT, CONFINEMENT, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pluginSessionsFixture } from "./repairHarness.ts"

const scratch = scratchDirectories("makina-role-checkout-only-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

/** This plugin's own code, which a confined role never sees. */
const PLUGIN_CODE = resolve(import.meta.dir, "..")

/** More than the sandboxed shell's own processes, fewer than any host. */
const FEW_PROCESSES = 5

const COMMAND = "echo hi"

/** A role checkout linked under the repository's factory state, as task and integration checkouts are. */
async function linkedCheckout(root: string): Promise<string> {
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await commitAll(root, "test: ignore factory state")
  return linkedCheckoutNamed(root, "task")
}

/** Another linked checkout `name` beside the first, as a run's sibling task checkouts are. */
async function linkedCheckoutNamed(root: string, name: string): Promise<string> {
  const checkout = join(root, ".makina", "factory", "plan", "wt", name)
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  return checkout
}

const PLAN = { slug: "0001-scope", relPath: "docs/plans/0001-scope", tasks: [] } as unknown as Plan

/** Rules that confine a role's reads to its checkout, as developers and reviewers receive. */
const CHECKOUT_ONLY = [CHECKOUT_ONLY_RULE]

test("only a final blanket external_directory deny confines a role to its checkout", () => {
  expect(confinesToCheckout(developerRules(PLAN))).toBe(true)
  expect(confinesToCheckout(reviewerRules(PLAN))).toBe(true)
  expect(confinesToCheckout(readOnlyArchitectRules())).toBe(true)
  expect(confinesToCheckout(implementingArchitectRules())).toBe(true)
  expect(confinesToCheckout([{ action: "*", resource: "*", effect: "allow" }])).toBe(false)
  expect(confinesToCheckout([CHECKOUT_ONLY_RULE, { ...CHECKOUT_ONLY_RULE, effect: "allow" }])).toBe(
    false,
  )
  // A narrower allow, such as a host's tool-output tree, leaves the blanket deny in force.
  expect(
    confinesToCheckout([
      CHECKOUT_ONLY_RULE,
      { ...CHECKOUT_ONLY_RULE, resource: "/x/*", effect: "allow" },
    ]),
  ).toBe(true)
})

test("a glob's static directory is its text before the first special character", () => {
  expect(globStaticDirectory("**/*.ts")).toBe(".")
  expect(globStaticDirectory("src/**/*.ts")).toBe("src/")
  expect(globStaticDirectory("/home/user/.config/*")).toBe("/home/user/.config/")
  expect(globStaticDirectory("../../other/{a,b}")).toBe("../../other/")
  expect(globStaticDirectory("README.md")).toBe(".")
  // A glob character is any of the claim grammar's metacharacters, so a bracket or brace closer cuts the static part too.
  expect(globStaticDirectory("/x/a]/*")).toBe("/x/")
  expect(globStaticDirectory("/x/a}/*")).toBe("/x/")
})

test("a checkout-only role's file tools reach its checkout and nothing else, links followed", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  await writeFile(join(h.root, "main-only"), "main\n")
  await writeFile(join(checkout, "own"), "own\n")
  const outside = join(await scratch(), "outside")
  await writeFile(outside, "outside\n")
  await symlink(outside, join(checkout, "escape"))
  const developer = await h.spawn(checkout, [], false, CHECKOUT_ONLY)
  expect((await h.hooks.read(developer, join(checkout, "own"))).content).toBe("own\n")
  const strays = [join(h.root, "main-only"), outside, join(checkout, "escape")]
  const refusals = await Promise.allSettled(strays.map((path) => h.hooks.read(developer, path)))
  for (const refusal of refusals) {
    expect(refusal.status === "rejected" && String(refusal.reason)).toContain(
      "is outside your checkout",
    )
  }
  // Writes outside the repository, allowed to other confined roles, are refused too.
  await expect(h.hooks.write(developer, join(await scratch(), "note"), "x")).rejects.toThrow(
    "is outside your checkout",
  )
  await h.hooks.write(developer, join(checkout, "written"), "ok")
  // A role without the rule still reads outside its checkout.
  const architect = await h.spawn(checkout, [], true)
  expect((await h.hooks.read(architect, outside)).content).toBe("outside\n")
})

test("a checkout-only refusal admits a readable tree named through a symbolic link, as the tree it links to", async () => {
  const root = await realpath(await scratch())
  const real = join(root, "real")
  await mkdir(real)
  await writeFile(join(real, "file.txt"), "shared\n")
  const link = join(root, "link")
  await symlink(real, link)
  const confinement: Confinement = {
    checkout: join(root, "checkout"),
    repository: root,
    gitDirectory: join(root, "checkout"),
    commonDirectory: join(root, "git"),
  }
  expect(await checkoutOnlyRefusal(join(link, "file.txt"), root, confinement, [link])).toBeUndefined()
  expect(await checkoutOnlyRefusal(join(real, "file.txt"), root, confinement, [link])).toBeUndefined()
  expect(await checkoutOnlyRefusal(join(root, "other"), root, confinement, [link])).toContain(
    "is outside your checkout",
  )
})

test("a checkout-only role reads, but never writes, a tree its spawn names readable", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  const sibling = await linkedCheckoutNamed(h.root, "blocked")
  await writeFile(join(sibling, "work"), "preserved\n")
  const architect = await h.spawnScoped(checkout, CHECKOUT_ONLY, { readable: [sibling] })
  expect((await h.hooks.read(architect, join(sibling, "work"))).content).toBe("preserved\n")
  await expect(h.hooks.write(architect, join(sibling, "work"), "x")).rejects.toThrow(
    "is outside your checkout",
  )
  // Without the grant the same sibling is out of reach.
  const other = await h.spawn(checkout, [], true, CHECKOUT_ONLY)
  await expect(h.hooks.read(other, join(sibling, "work"))).rejects.toThrow(
    "is outside your checkout",
  )
})

test("without a sandbox that hides the host, a checkout-only role keeps its shell under the write confinement", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  const probe = reloadSafeRegistry<SandboxProbe>(CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const architect = await h.spawn(checkout, [], true, CHECKOUT_ONLY)
    // An architect is never left without a shell: its commands still run in its checkout.
    expect((await h.hooks.shell(architect, "printf ok", checkout)).content).toBe("ok")
    // A write outside the checkout is still refused, by the sandbox or by detection.
    await expect(
      h.hooks.shell(architect, `printf stray > ${join(h.root, "stray")}`, checkout),
    ).rejects.toThrow()
  } finally {
    probe.probe = saved
  }
})

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "with a checkout-only bubblewrap sandbox",
  () => {
    test("a checkout-only role's shell sees its checkout, Git and scratch, but no home, main tree or other process", async () => {
      const h = await fixture()
      const checkout = await linkedCheckout(h.root)
      await writeFile(join(h.root, "main-only"), "main\n")
      const reviewer = await h.spawn(checkout, [], true, CHECKOUT_ONLY)
      const log = await h.hooks.shell(
        reviewer,
        'git log -1 --format=%s && printf ok > inside && printf ok > "$TMPDIR/scratch" && cat "$TMPDIR/scratch"',
        checkout,
      )
      expect(log.content).toContain("test: ignore factory state")
      expect(log.content).toContain("ok")
      expect(await readFile(join(checkout, "inside"), "utf8")).toBe("ok")
      await expect(
        h.hooks.shell(reviewer, `cat ${join(h.root, "main-only")}`, checkout),
      ).rejects.toThrow("No such file or directory")
      // The home keeps only bound-back toolchains, Git configuration and the role's own trees: no
      // host's code, database or state, and no other project.
      const hostTrees = [
        PLUGIN_CODE,
        join(homedir(), ".local", "share", "opencode"),
        join(homedir(), ".local", "state", "makina"),
        join(homedir(), ".config", "opencode"),
        join(homedir(), CLAUDE_HOME_DIRECTORY),
        join(homedir(), "Workspace"),
      ]
      const probe = hostTrees.map((path) => `test -e ${path} && echo ${path}`).join("; ")
      const visible = await h.hooks.shell(reviewer, `${probe}; true`, checkout)
      expect(visible.content.trim()).toBe("")
      // Toolchains installed under the home still run, so architects keep their diagnostics.
      if (Bun.which("cargo") !== null) {
        const cargo = await h.hooks.shell(reviewer, "cargo --version", checkout)
        expect(cargo.content).toStartWith("cargo ")
      }
      const processes = await h.hooks.shell(reviewer, "ls /proc | grep -c '^[0-9]'", checkout)
      expect(Number(processes.content.trim())).toBeLessThan(FEW_PROCESSES)
    })
  },
)

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "with a checkout-only sandbox over a main working tree whose Git directory is separate",
  () => {
    test("a checkout-only main-tree role runs Git through its separate Git directory, which lies under the hidden home", async () => {
      const h = await fixture()
      const base = await realpath(await scratch())
      const main = join(base, "main")
      const gitDir = join(base, "git-dir")
      await mkdir(main)
      await gitOk(main, ["init", "-q", "--separate-git-dir", gitDir])
      await gitOk(main, ["config", "user.email", "test@example.invalid"])
      await gitOk(main, ["config", "user.name", "test"])
      await gitOk(main, ["config", "commit.gpgsign", "false"])
      // Git records no main working tree for a separate Git directory; confinement needs it recorded.
      await gitOk(main, ["config", "core.worktree", main])
      await writeFile(join(main, "README"), "readme\n")
      await commitAll(main, "test: init")
      const repairer = await h.spawn(main, [], true, CHECKOUT_ONLY)
      const log = await h.hooks.shell(
        repairer,
        "git status --short && git log -1 --format=%s",
        main,
      )
      expect(log.content).toContain("test: init")
      await h.hooks.shell(
        repairer,
        "printf ok > inside && git add inside && git commit -qm 'test: role commit'",
        main,
      )
      expect((await gitOk(main, ["log", "-1", "--format=%s"])).trim()).toBe("test: role commit")
    })
  },
)

test("a checkout-only command hides the private roots before binding back the role's trees and build directory", () => {
  const command = checkoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    hidden: ["/home", "/tmp"],
    writable: ["/home/u/.cache/build"],
  })
  expect(command).toBe(
    `exec bwrap --dev-bind / / '--unshare-pid' '--proc' '/proc' '--tmpfs' '/home' '--tmpfs' '/tmp' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt' '--bind' '/home/u/.cache/build' '/home/u/.cache/build' --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'`,
  )
})

test("a checkout-only shell keeps home toolchains and Git configuration, never a host's own tree", async () => {
  const home = await realpath(await scratch())
  const made = [
    [".cargo", "bin"],
    [".rustup"],
    [".local", "bin"],
    [".local", "share", "opencode"],
    [".opencode", "bin"],
    [".config", "git"],
  ]
  await Promise.all(made.map((parts) => mkdir(join(home, ...parts), { recursive: true })))
  await writeFile(join(home, ".gitconfig"), "[user]\n")
  const path = [".cargo/bin", ".local/bin", ".opencode/bin", ".local/share/opencode/bin"]
    .map((entry) => join(home, entry))
    .concat("/usr/bin")
    .join(":")
  const variables = Object.fromEntries([
    ["HOME", home],
    ["PATH", path],
    ["TMPDIR", "/build/scratch-1"],
  ])
  const repository = await realpath(await scratch())
  await initTestRepository(repository)
  const scope = await checkoutOnlyShellScope(await roleConfinement(repository), variables)
  // The home is hidden, itself or through a root that holds it.
  expect(scope.hidden.some((root) => home === root || home.startsWith(`${root}/`))).toBe(true)
  expect(scope.writable).toEqual([
    "/build",
    join(home, ".cargo"),
    join(home, ".local", "bin"),
    join(home, ".rustup"),
  ])
  expect(scope.readable).toEqual([join(home, ".gitconfig"), join(home, ".config", "git")])
})

test("a checkout-only shell binds the hook interpreter's tree and the claude launcher's directory read-only", async () => {
  const home = await realpath(await scratch())
  const bunBin = join(home, ".bun", "bin")
  const launcherDir = join(home, ".local", "bin")
  await mkdir(bunBin, { recursive: true })
  await mkdir(launcherDir, { recursive: true })
  const interpreter = join(bunBin, "bun")
  await writeFile(interpreter, "#!/bin/sh\n")
  await writeFile(join(launcherDir, "claude"), "#!/bin/sh\n")
  const variables = Object.fromEntries([
    ["HOME", home],
    ["PATH", [bunBin, launcherDir, "/usr/bin"].join(":")],
    ["TMPDIR", "/build/scratch-pinned"],
  ])
  const repository = await realpath(await scratch())
  await initTestRepository(repository)
  const scope = await checkoutOnlyShellScope(
    await roleConfinement(repository),
    variables,
    interpreter,
  )
  // A role's Bash could otherwise rm and replace the interpreter or launcher every PreToolUse hook runs.
  expect(scope.held).toEqual(expect.arrayContaining([interpreter, bunBin, launcherDir]))
  expect(scope.held).not.toContain(join(home, ".bun"))
  expect(scope.readable).not.toContain(join(home, ".bun"))
})

test("a checkout-only shell keeps a pinned interpreter's toolchain tree writable beyond the interpreter and its directory", async () => {
  const home = await realpath(await scratch())
  const bunBin = join(home, ".bun", "bin")
  await mkdir(join(home, ".bun", "install", "cache"), { recursive: true })
  await mkdir(bunBin, { recursive: true })
  const interpreter = join(bunBin, "bun")
  await writeFile(interpreter, "#!/bin/sh\n")
  const variables = Object.fromEntries([
    ["HOME", home],
    ["PATH", [bunBin, "/usr/bin"].join(":")],
    ["TMPDIR", "/build/scratch-cache"],
  ])
  const repository = await realpath(await scratch())
  await initTestRepository(repository)
  const scope = await checkoutOnlyShellScope(
    await roleConfinement(repository),
    variables,
    interpreter,
  )
  // Bun's package cache lies under the pinned tree, so that tree stays writable; only the held paths are not.
  expect(scope.writable).toContain(join(home, ".bun"))
  expect(scope.held).toEqual(expect.arrayContaining([interpreter, bunBin]))
  expect(scope.held).not.toContain(join(home, ".bun"))
})
