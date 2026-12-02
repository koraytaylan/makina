import { afterEach, describe, expect, test } from "bun:test"
import { access, readFile, realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  factoryTaskCheckout,
  removeRoleHookFixtures,
} from "@makina/claude/test/claudeRoleHarness.ts"
import { gitOk } from "@makina/core/git.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import { pluginSessionsFixture } from "@makina/opencode/test/pluginSessionsFixture.ts"
import { separateGitDirectoryCheckout } from "./roleConfinementCheckout.ts"

const scratch = scratchDirectories("makina-role-elsewhere-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

test("a role's file-tool writes reach only its own checkout, never the rest of the repository", async () => {
  const h = await fixture()
  const checkout = await factoryTaskCheckout(h.root)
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

describe.skipIf(!(await sandboxAvailable(process.cwd())))("with a bubblewrap sandbox", () => {
  test("a role's shell writes its own checkout and reads Git, but the repository is read-only", async () => {
    const h = await fixture()
    const checkout = await factoryTaskCheckout(h.root)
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
    ).rejects.toThrow(bySandbox("Read-only file system", "Operation not permitted"))
    await expect(access(join(h.root, "stray"))).rejects.toThrow("ENOENT")
  })
})

/** Whether a sandboxed role's shell command is refused by the read-only filesystem. */
/** How a refused write reads: bubblewrap's read-only bind, or Seatbelt's denial. */
const READ_ONLY = bySandbox("Read-only file system", "Operation not permitted")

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
