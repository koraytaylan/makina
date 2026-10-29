import { afterEach, describe, expect, test } from "bun:test"
import { access, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process from "node:process"
import { commitAll, gitOk } from "../src/git.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import {
  SANDBOX_REGISTRY_KEY,
  type SandboxProbe,
  sandboxAvailable,
} from "../src/roleConfinement.ts"
import { removeFixtures } from "./execution.ts"
import { pluginSessionsFixture } from "./repairHarness.ts"

const cleanups: Array<() => Promise<void>> = []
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
  const elsewhere = join(await mkdtemp(join(tmpdir(), "makina-role-elsewhere-")), "note")
  cleanups.push(() => removeFixtures([dirname(elsewhere)]))
  await h.hooks.write(architect, elsewhere, "ok")
  expect(await readFile(elsewhere, "utf8")).toBe("ok")
})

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
