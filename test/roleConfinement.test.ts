import { afterEach, describe, expect, test } from "bun:test"
import { access, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { developerRules, reviewerRules } from "../src/factoryContext.ts"
import { commitAll, gitOk } from "../src/git.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import {
  bashWritesSharedGit,
  CHECKOUT_ONLY_RULE,
  CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY,
  CHECKOUT_ONLY_SHELL_REFUSAL,
  checkoutOnlyCommand,
  checkoutOnlySandboxAvailable,
  confinedCommand,
  confinesToCheckout,
  globStaticDirectory,
  SANDBOX_REGISTRY_KEY,
  type SandboxProbe,
  sandboxAvailable,
} from "../src/roleConfinement.ts"
import type { Plan } from "../src/types.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
import { CHECKOUT, CONFINEMENT, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { pluginSessionsFixture } from "./repairHarness.ts"

const scratch = scratchDirectories("makina-role-elsewhere-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

/** A role checkout linked under the repository's factory state, as task and integration checkouts are. */
async function linkedCheckout(root: string): Promise<string> {
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await commitAll(root, "test: ignore factory state")
  const checkout = join(root, ".makina", "factory", "plan", "wt", "task")
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  return checkout
}

test("a role's file-tool writes reach only its own checkout, never the rest of the repository", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  const architect = await h.spawn(checkout, [], true)
  // Refused directly, through a link out of the checkout, and through `..` steps.
  await symlink(h.root, join(checkout, "escape"))
  const strays = [join(h.root, "stray"), "escape/stray", "../../../../../stray"]
  const refusals = await Promise.allSettled(
    strays.map((path) => h.hooks.write(architect, path, "stray")),
  )
  for (const refusal of refusals) {
    expect(refusal.status === "rejected" && String(refusal.reason)).toContain(
      "is outside your checkout",
    )
  }
  await expect(access(join(h.root, "stray"))).rejects.toThrow("ENOENT")
  await h.hooks.write(architect, join(checkout, "written"), "ok")
  expect(await readFile(join(checkout, "written"), "utf8")).toBe("ok")
  // Outside the repository (scratch and caches) the role writes as before.
  const elsewhere = join(await scratch(), "note")
  await h.hooks.write(architect, elsewhere, "ok")
  expect(await readFile(elsewhere, "utf8")).toBe("ok")
})

/**
 * A repository whose Git directory lives outside its working tree (`git init --separate-git-dir`), with one
 * linked checkout under its factory state, so its shared Git directory is not named `.git`.
 */
async function separateGitDirectoryCheckout(base: string) {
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
  const checkout = join(main, ".makina", "factory", "plan", "wt", "task")
  await gitOk(main, ["worktree", "add", "-q", "--detach", checkout])
  return { main, gitDir, checkout }
}

describe.skipIf(!(await sandboxAvailable(process.cwd())))("with a bubblewrap sandbox", () => {
  test("a role's shell writes its own checkout and reads Git, but the repository is read-only", async () => {
    const h = await fixture()
    const checkout = await linkedCheckout(h.root)
    const architect = await h.spawn(checkout, [], true)
    await h.hooks.shell(architect, "printf ok > inside", checkout)
    expect(await readFile(join(checkout, "inside"), "utf8")).toBe("ok")
    // Git still reads the shared repository and updates the checkout's own index.
    const log = await h.hooks.shell(
      architect,
      "git status --short && git log -1 --format=%s",
      checkout,
    )
    expect(log.content).toContain("test: ignore factory state")
    // The shared object store and refs are read-only, so a role cannot commit or stash there.
    await expect(
      h.hooks.shell(architect, "git add inside && git commit -qm stray", checkout),
    ).rejects.toThrow()
    await expect(
      h.hooks.shell(architect, `printf stray > ${join(h.root, "stray")}`, checkout),
    ).rejects.toThrow("Read-only file system")
    await expect(access(join(h.root, "stray"))).rejects.toThrow("ENOENT")
  })
})

/** Whether a sandboxed role's shell command is refused by the read-only filesystem. */
const READ_ONLY = "Read-only file system"

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "with a bubblewrap sandbox over Git",
  () => {
    test("a linked checkout of a separate Git directory cannot write the main working tree it lives in", async () => {
      const h = await fixture()
      const { main, checkout } = await separateGitDirectoryCheckout(await realpath(await scratch()))
      const architect = await h.spawn(checkout, [], true)
      const stray = join(main, "stray")
      await expect(h.hooks.shell(architect, `printf stray > ${stray}`, checkout)).rejects.toThrow(
        READ_ONLY,
      )
      await expect(h.hooks.write(architect, stray, "stray")).rejects.toThrow(
        `refused: ${stray} is outside your checkout ${checkout}`,
      )
      await expect(access(stray)).rejects.toThrow("ENOENT")
      await h.hooks.shell(architect, "printf ok > inside", checkout)
      expect(await readFile(join(checkout, "inside"), "utf8")).toBe("ok")
    })

    test("a linked checkout of a repository with a separate Git directory cannot write that directory's refs or config", async () => {
      const h = await fixture()
      const base = await realpath(await scratch())
      const { gitDir, checkout } = await separateGitDirectoryCheckout(base)
      const architect = await h.spawn(checkout, [], true)
      await h.hooks.shell(architect, "printf ok > inside", checkout)
      expect(await readFile(join(checkout, "inside"), "utf8")).toBe("ok")
      // Git reads the shared directory and updates the checkout's own index.
      const status = await h.hooks.shell(
        architect,
        "git status --short && git log -1 --format=%s",
        checkout,
      )
      expect(status.content).toContain("test: init")
      // The shared directory is not the role's: its refs and config are read-only.
      const refs = join(gitDir, "refs", "heads", "evil")
      await expect(h.hooks.shell(architect, `touch ${refs}`, checkout)).rejects.toThrow(READ_ONLY)
      await expect(
        h.hooks.shell(architect, `printf x >> ${join(gitDir, "config")}`, checkout),
      ).rejects.toThrow(READ_ONLY)
      await expect(
        h.hooks.shell(architect, "git update-ref refs/heads/evil HEAD", checkout),
      ).rejects.toThrow()
      await expect(access(refs)).rejects.toThrow("ENOENT")
    })
  },
)

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "with a bubblewrap sandbox over a main working tree",
  () => {
    test("a role in a main working tree commits through Bash into the shared .git, which its file tools never write", async () => {
      const h = await fixture()
      const architect = await h.spawn(h.root, [], true)
      await h.hooks.shell(
        architect,
        "printf ok > inside && git add inside && git commit -qm 'test: role commit'",
        h.root,
      )
      expect(await readFile(join(h.root, "inside"), "utf8")).toBe("ok")
      // The commit landed in the repository's own history, so the role's Bash wrote the shared .git.
      expect((await gitOk(h.root, ["log", "-1", "--format=%s"])).trim()).toBe("test: role commit")
      await h.hooks.shell(architect, "git update-ref refs/heads/role-made HEAD", h.root)
      expect((await gitOk(h.root, ["rev-parse", "refs/heads/role-made"])).trim()).toBe(
        (await gitOk(h.root, ["rev-parse", "HEAD"])).trim(),
      )
    })
  },
)

test("a main working tree's file tools refuse its shared .git, whatever its Bash may write", async () => {
  const h = await fixture()
  const architect = await h.spawn(h.root, [], true)
  const config = join(h.root, ".git", "config")
  const before = await readFile(config, "utf8")
  await expect(h.hooks.write(architect, config, "x")).rejects.toThrow(
    `refused: ${config} is inside the shared Git directory ${join(h.root, ".git")}`,
  )
  await expect(
    h.hooks.write(architect, join(h.root, ".git", "hooks", "pre-commit"), "x"),
  ).rejects.toThrow("is inside the shared Git directory")
  expect(await readFile(config, "utf8")).toBe(before)
})

test("a linked role's file tools refuse a separate shared Git directory, which lies outside the repository", async () => {
  const h = await fixture()
  const { gitDir, checkout } = await separateGitDirectoryCheckout(await realpath(await scratch()))
  const architect = await h.spawn(checkout, [], true)
  const config = join(gitDir, "config")
  const before = await readFile(config, "utf8")
  await expect(h.hooks.write(architect, config, "x")).rejects.toThrow(
    `refused: ${config} is inside the shared Git directory ${gitDir}`,
  )
  expect(await readFile(config, "utf8")).toBe(before)
})

test("the named Bash rule binds a main working tree's shared .git through its writable checkout, and no other", () => {
  const mainTree = {
    checkout: "/repo",
    repository: "/repo",
    gitDirectory: "/repo/.git",
    commonDirectory: "/repo/.git",
  }
  expect(bashWritesSharedGit(mainTree)).toBe(true)
  expect(confinedCommand(COMMAND, "/bin/bash", mainTree)).toBe(
    `exec bwrap --dev-bind / / '--ro-bind' '/repo' '/repo' '--bind' '/repo' '/repo' --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
  expect(bashWritesSharedGit(CONFINEMENT)).toBe(false)
})

test("without a sandbox, a role shell command that changed the main working tree fails", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  const probe = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const architect = await h.spawn(checkout, [], true)
    await expect(
      h.hooks.shell(architect, `printf stray > ${join(h.root, "stray")}`, checkout),
    ).rejects.toThrow("is outside your checkout")
    await h.hooks.shell(architect, "printf ok > inside", checkout)
  } finally {
    probe.probe = saved
  }
})

test("without a sandbox, a separate-Git-directory role's write to its main working tree is detected after it runs, not prevented", async () => {
  const h = await fixture()
  const { main, checkout } = await separateGitDirectoryCheckout(await realpath(await scratch()))
  const probe = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const architect = await h.spawn(checkout, [], true)
    const stray = join(main, "stray")
    await expect(h.hooks.shell(architect, `printf stray > ${stray}`, checkout)).rejects.toThrow(
      `refused: ${main} is outside your checkout`,
    )
    // The limit, stated in the role's documentation: the write landed before the refusal and nothing undoes it.
    expect(await readFile(stray, "utf8")).toBe("stray")
  } finally {
    probe.probe = saved
  }
})

test("a mask holding the role's checkout is applied before the checkout's binds, so the checkout stays visible", () => {
  const masks = [{ path: "/repo", kind: "directory" as const }]
  expect(confinedCommand(COMMAND, "/bin/bash", CONFINEMENT, masks)).toBe(
    `exec bwrap --dev-bind / / '--ro-bind' '/repo' '/repo' '--tmpfs' '/repo' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt' --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})

const COMMAND = "echo hi"
const BIND_PREFIX = `exec bwrap --dev-bind / / '--ro-bind' '/repo' '/repo' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt'`

test("without masks the confined command keeps the OpenCode form exactly", () => {
  expect(confinedCommand(COMMAND, "/bin/bash", CONFINEMENT)).toBe(
    `${BIND_PREFIX} --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})

test("masks hide a directory behind a tmpfs and a file behind /dev/null, after the binds", () => {
  const masks = [
    { path: "/state/role", kind: "directory" as const },
    { path: "/state/role/bridge-token", kind: "file" as const },
  ]
  expect(confinedCommand(COMMAND, "/bin/bash", CONFINEMENT, masks)).toBe(
    `${BIND_PREFIX} '--tmpfs' '/state/role' '--ro-bind' '/dev/null' '/state/role/bridge-token' --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})

const PLAN = { slug: "0001-scope", relPath: "docs/plans/0001-scope", tasks: [] } as unknown as Plan

/** Rules that confine a role's reads to its checkout, as developers and reviewers receive. */
const CHECKOUT_ONLY = [CHECKOUT_ONLY_RULE]

test("only a final blanket external_directory deny confines a role to its checkout", () => {
  expect(confinesToCheckout(developerRules(PLAN))).toBe(true)
  expect(confinesToCheckout(reviewerRules(PLAN))).toBe(true)
  expect(confinesToCheckout(readOnlyArchitectRules())).toBe(false)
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
  for (const path of [join(h.root, "main-only"), outside, join(checkout, "escape")]) {
    await expect(h.hooks.read(developer, path)).rejects.toThrow("is outside your checkout")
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

test("a checkout-only role runs no raw shell on a host that cannot sandbox it to its checkout", async () => {
  const h = await fixture()
  const checkout = await linkedCheckout(h.root)
  const probe = reloadSafeRegistry<SandboxProbe>(CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const reviewer = await h.spawn(checkout, [], true, CHECKOUT_ONLY)
    await expect(h.hooks.shell(reviewer, "true", checkout)).rejects.toThrow(
      CHECKOUT_ONLY_SHELL_REFUSAL,
    )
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
      const home = await h.hooks.shell(reviewer, `ls -A ${homedir()}`, checkout)
      // Only the bound-back trees' ancestors remain under the hidden home.
      expect(home.content.split("\n").filter(Boolean)).not.toContain(".config")
      expect(home.content.split("\n").filter(Boolean).length).toBeLessThanOrEqual(2)
      const processes = await h.hooks.shell(reviewer, "ls /proc | grep -c '^[0-9]'", checkout)
      expect(Number(processes.content.trim())).toBeLessThan(5)
    })
  },
)

test("a checkout-only command hides the private roots before binding back the role's trees and build directory", () => {
  const command = checkoutOnlyCommand(COMMAND, "/bin/bash", CONFINEMENT, {
    hidden: ["/home", "/tmp"],
    writable: ["/home/u/.cache/build"],
  })
  expect(command).toBe(
    `exec bwrap --dev-bind / / '--unshare-pid' '--proc' '/proc' '--tmpfs' '/home' '--tmpfs' '/tmp' '--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt' '--bind' '/home/u/.cache/build' '/home/u/.cache/build' --die-with-parent -- '/bin/bash' -c 'echo hi'`,
  )
})
