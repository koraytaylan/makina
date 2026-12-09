import { expect, test } from "bun:test"
import { access, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { confinedWriteRefusal, roleConfinement } from "../src/roleConfinement.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-links-")

test("a file-tool write through a dangling link that steps back out of a linked directory is refused where it would land", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "a.ts"), "export {}\n")
  await commitAll(root, "test: seed repository")
  const checkout = join(root, ".makina", "checkout")
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  const confinement = await roleConfinement(checkout)
  // Each pair of links reads as a path inside the checkout when `..` is taken as text.
  await symlink(join(root, "src"), join(checkout, "tree"))
  await symlink("tree/../planted", join(checkout, "stray"))
  await symlink(join(root, ".git", "refs"), join(checkout, "store"))
  await symlink("store/../hooks/post-checkout", join(checkout, "hook"))
  expect(String(await confinedWriteRefusal("stray", checkout, confinement))).toContain(
    `refused: stray is outside your checkout ${confinement.checkout}`,
  )
  const hook = join(checkout, "hook")
  expect(String(await confinedWriteRefusal(hook, checkout, confinement))).toContain(
    `refused: ${hook} is inside the shared Git directory ${confinement.commonDirectory}`,
  )
  await expect(access(join(root, "planted"))).rejects.toMatchObject({ code: "ENOENT" })
  // The same step back inside the checkout stays writable.
  await mkdir(join(checkout, "lib"))
  await symlink("lib/../kept", join(checkout, "inner"))
  expect(await confinedWriteRefusal("inner", checkout, confinement)).toBeUndefined()
})

test("a file-tool write named through a link and back out of it with `..` is refused where the kernel would open it", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src", "a.ts"), "export {}\n")
  await commitAll(root, "test: seed repository")
  const checkout = join(root, ".makina", "checkout")
  await gitOk(root, ["worktree", "add", "-q", "--detach", checkout])
  const confinement = await roleConfinement(checkout)
  // Each path reads as one inside the checkout when its `..` is taken as text before the link is read.
  await symlink(join(root, "src"), join(checkout, "tree"))
  await symlink(join(root, ".git", "refs"), join(checkout, "store"))
  const planted = `${checkout}/tree/../planted`
  expect(String(await confinedWriteRefusal(planted, checkout, confinement))).toContain(
    `refused: ${planted} is outside your checkout ${confinement.checkout}`,
  )
  expect(String(await confinedWriteRefusal("tree/../planted", checkout, confinement))).toContain(
    `refused: tree/../planted is outside your checkout ${confinement.checkout}`,
  )
  const hook = "store/../hooks/post-checkout"
  expect(String(await confinedWriteRefusal(hook, checkout, confinement))).toContain(
    `refused: ${hook} is inside the shared Git directory ${confinement.commonDirectory}`,
  )
  // The same step back out of a directory, or of a link to one, inside the checkout stays writable.
  await mkdir(join(checkout, "lib"))
  await symlink("lib", join(checkout, "alias"))
  expect(await confinedWriteRefusal("lib/../kept", checkout, confinement)).toBeUndefined()
  expect(
    await confinedWriteRefusal(`${checkout}/alias/../kept`, checkout, confinement),
  ).toBeUndefined()
})
