import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import {
  CHECKOUT,
  CONFINEMENT,
  factoryTaskCheckout,
  factoryTaskCheckoutNamed,
  removeRoleHookFixtures,
} from "@makina/claude/test/claudeRoleHarness.ts"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import {
  developerRules,
  implementingArchitectRules,
  reviewerRules,
} from "@makina/core/factoryRoles.ts"
import { HOST_CONFIGURATION_NAMES } from "@makina/core/hostConfigurationPaths.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import {
  CHECKOUT_ONLY_RULE,
  CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY,
  checkoutOnlyRefusal,
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  globStaticDirectory,
  PLUGIN_CODE_ROOT,
} from "@makina/core/roleCheckoutOnly.ts"
import { roleConfinement, type SandboxProbe } from "@makina/core/roleConfinement.ts"
import { CLAUDE_HOME_DIRECTORY, ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { BWRAP_PREFIX, bubblewrapCheckoutOnlyCommand } from "@makina/core/roleSandboxBubblewrap.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import type { Plan } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { pluginSessionsFixture } from "@makina/opencode/test/pluginSessionsFixture.ts"

const scratch = scratchDirectories("makina-role-checkout-only-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

/** More than the sandboxed shell's own processes, fewer than any host. */
const FEW_PROCESSES = 5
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
  // A bare bracket or brace closer is literal to a glob matcher, so the static part keeps its directory.
  expect(globStaticDirectory("/x/a]/*")).toBe("/x/a]/")
  expect(globStaticDirectory("/x/a}/*")).toBe("/x/a}/")
  expect(globStaticDirectory("/x/a[b]/*")).toBe("/x/")
})

test("a checkout-only refusal rejects an unresolvable allowed tree instead of admitting or refusing past it", async () => {
  const base = await scratch()
  await symlink(join(base, "b"), join(base, "a"))
  await symlink(join(base, "a"), join(base, "b"))
  await expect(
    checkoutOnlyRefusal(join(base, "stray"), CHECKOUT, CONFINEMENT, [join(base, "a")]),
  ).rejects.toMatchObject({ code: "ELOOP" })
})

test("a checkout-only role's file tools reach its checkout and nothing else, links followed", async () => {
  const h = await fixture()
  const checkout = await factoryTaskCheckout(h.root)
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

test("a checkout-only role reads, but never writes, a tree its spawn names readable", async () => {
  const h = await fixture()
  const checkout = await factoryTaskCheckout(h.root)
  const sibling = await factoryTaskCheckoutNamed(h.root, "blocked")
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
  const checkout = await factoryTaskCheckout(h.root)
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
      const checkout = await factoryTaskCheckout(h.root)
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
      ).rejects.toThrow(bySandbox("No such file or directory", "Operation not permitted"))
      // The home keeps only bound-back toolchains, Git configuration and the role's own trees: no
      // host's code, database or state, and no other project.
      const hostTrees = [
        PLUGIN_CODE_ROOT,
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
      // Where the host has no cargo there is nothing to keep, so only a host with one must show it.
      const cargo = await h.hooks.shell(reviewer, "cargo --version || true", checkout)
      expect(cargo.content.startsWith("cargo ") || Bun.which("cargo") === null).toBe(true)
      // Bubblewrap's `/proc` shows the shell's own processes alone; under Seatbelt the process list is refused whole.
      const processes = await h.hooks.shell(
        reviewer,
        bySandbox("ls /proc | grep -c '^[0-9]'", "pgrep . 2>/dev/null | grep -c '^[0-9]'; true"),
        checkout,
      )
      expect(Number(processes.content.trim())).toBeLessThan(FEW_PROCESSES)
    })
  },
)

test("a checkout-only command hides the private roots before binding back the role's trees and build directory, and ends with the Git configuration files read-only", () => {
  const command = bubblewrapCheckoutOnlyCommand("echo hi", BASH_PROGRAM, CONFINEMENT, {
    hidden: ["/home", "/tmp"],
    writable: ["/home/u/.cache/build"],
  })
  expect(command).toBe(
    `${BWRAP_PREFIX} '--unshare-pid' '--proc' '/proc' '--tmpfs' '/home' '--tmpfs' '/tmp' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt' '--bind-try' '/repo/.git/wt/info' '/repo/.git/wt/info' '--bind' '/home/u/.cache/build' '/home/u/.cache/build' '--ro-bind' '${CHECKOUT}/.git' '${CHECKOUT}/.git' '--ro-bind' '/repo/.git/wt/commondir' '/repo/.git/wt/commondir' '--ro-bind' '/repo/.git/wt/config.worktree' '/repo/.git/wt/config.worktree' '--ro-bind-try' '/repo/.git/wt/info/sparse-checkout' '/repo/.git/wt/info/sparse-checkout' ${HOST_CONFIGURATION_NAMES.map((name) => `'--ro-bind-try' '${CHECKOUT}/${name}' '${CHECKOUT}/${name}'`).join(" ")} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'; exit $?`,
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
  await writeFile(join(launcherDir, ROLE_EXECUTABLE), "#!/bin/sh\n")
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
