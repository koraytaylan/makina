import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { removeRoleHookFixtures } from "@makina/claude/test/claudeRoleHarness.ts"
import { isRefusal, refusalReason } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import {
  CHECKOUT_ONLY_RULE,
  checkoutOnlyRefusal,
  checkoutOnlySandboxAvailable,
  globStaticDirectory,
} from "@makina/core/roleCheckoutOnly.ts"
import type { Confinement } from "@makina/core/roleConfinement.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pluginSessionsFixture } from "@makina/opencode/test/pluginSessionsFixture.ts"

const scratch = scratchDirectories("makina-role-checkout-only-refusals-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

/** The rules that confine a role to its checkout, as developers and reviewers receive. */
const CHECKOUT_ONLY = [CHECKOUT_ONLY_RULE]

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
  expect(
    await checkoutOnlyRefusal(join(link, "file.txt"), root, confinement, [link]),
  ).toBeUndefined()
  expect(
    await checkoutOnlyRefusal(join(real, "file.txt"), root, confinement, [link]),
  ).toBeUndefined()
  expect(await checkoutOnlyRefusal(join(root, "other"), root, confinement, [link])).toContain(
    "is outside your checkout",
  )
})

test("a checkout-only refusal covers a path named through a link and back out of it with `..`, where the kernel would open it", async () => {
  const root = await realpath(await scratch())
  const checkout = join(root, "checkout")
  await mkdir(join(root, "other", "src"), { recursive: true })
  await mkdir(join(root, "shared", "docs"), { recursive: true })
  await mkdir(join(checkout, "lib"), { recursive: true })
  // Each path reads as one inside the checkout when its `..` is taken as text before the link is read.
  await symlink(join(root, "other", "src"), join(checkout, "tree"))
  await symlink(join(root, "shared", "docs"), join(checkout, "docs"))
  const confinement: Confinement = {
    checkout,
    repository: root,
    gitDirectory: checkout,
    commonDirectory: join(root, "git"),
  }
  const planted = `${checkout}/tree/../planted`
  expect(String(await checkoutOnlyRefusal(planted, checkout, confinement))).toContain(
    `refused: ${planted} is outside your checkout ${checkout};`,
  )
  expect(String(await checkoutOnlyRefusal("tree/../planted", checkout, confinement))).toContain(
    `refused: tree/../planted is outside your checkout ${checkout};`,
  )
  // Where the kernel would open it is a readable tree, or still the checkout: no refusal.
  expect(
    await checkoutOnlyRefusal("docs/../notes", checkout, confinement, [join(root, "shared")]),
  ).toBeUndefined()
  expect(await checkoutOnlyRefusal("lib/../kept", checkout, confinement)).toBeUndefined()
})

test("a checkout-only refusal is a host refusal whose reason names the path it refused", async () => {
  const root = await realpath(await scratch())
  const outside = join(root, "other", "file.txt")
  const confinement: Confinement = {
    checkout: join(root, "checkout"),
    repository: root,
    gitDirectory: join(root, "checkout"),
    commonDirectory: join(root, "git"),
  }
  const message = await checkoutOnlyRefusal(outside, root, confinement)
  expect(message).toBeDefined()
  expect(isRefusal(String(message))).toBe(true)
  expect(refusalReason(String(message))).toStartWith(`${outside} is outside your checkout`)
  expect(String(message).split("refused:")).toHaveLength(2)
})

test("a glob inside a checkout whose path holds a bracket or brace closer is still admitted", async () => {
  const root = await realpath(await scratch())
  const checkout = join(root, "b]x", "repo")
  await mkdir(join(checkout, "src"), { recursive: true })
  const confinement: Confinement = {
    checkout,
    repository: root,
    gitDirectory: checkout,
    commonDirectory: join(root, "git"),
  }
  const pattern = join(checkout, "src", "*.ts")
  expect(await checkoutOnlyRefusal(globStaticDirectory(pattern), root, confinement)).toBeUndefined()
})

/** Permission bits of a directory no one may enter, so a path under it cannot be resolved. */
const SEALED_MODE = 0o000
/** Permission bits restoring a directory a test sealed, so the fixture can be removed. */
const OPEN_MODE = 0o755

test("an allowed tree that cannot be resolved rejects with its cause, and a path inside the checkout is still allowed", async () => {
  const root = await realpath(await scratch())
  const checkout = join(root, "checkout")
  const sealed = join(root, "sealed")
  await mkdir(checkout)
  await mkdir(sealed)
  await writeFile(join(checkout, "a.txt"), "inside\n")
  const confinement: Confinement = {
    checkout,
    repository: root,
    gitDirectory: checkout,
    commonDirectory: join(root, "git"),
  }
  await chmod(sealed, SEALED_MODE)
  try {
    const unresolvable = [join(sealed, "tree")]
    expect(
      await checkoutOnlyRefusal(join(checkout, "a.txt"), root, confinement, unresolvable),
    ).toBeUndefined()
    // The unreadable tree is not a missing one, so the refusal names its cause rather than "outside your checkout".
    await expect(
      checkoutOnlyRefusal(join(root, "other"), root, confinement, unresolvable),
    ).rejects.toMatchObject({ code: "EACCES" })
  } finally {
    await chmod(sealed, OPEN_MODE)
  }
})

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
