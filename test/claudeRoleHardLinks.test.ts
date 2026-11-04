import { expect, test } from "bun:test"
import { chmod, link, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hardLinkRefusal } from "../src/claude/roleHardLinks.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-hard-links-")
/** The mode an unreadable test directory gets back, so the fixture can be removed. */
const READABLE_DIRECTORY_MODE = 0o755

/** A checkout and a protected tree beside it, both canonical, with one file in the protected tree. */
async function layout() {
  const base = await realpath(await scratch())
  const checkout = join(base, "checkout")
  const state = join(base, "state")
  await mkdir(checkout)
  await mkdir(state)
  await writeFile(join(checkout, "README.md"), "readme\n")
  const secret = join(state, "bridge-token")
  await writeFile(secret, "secret\n")
  return { base, checkout, state, secret }
}

test("a checkout with no file of more than one link needs no protected tree walked, and starts", async () => {
  const { checkout, state } = await layout()
  expect(await hardLinkRefusal(checkout, [state])).toBeUndefined()
})

test("two names for one file inside the checkout are its own, and the role starts", async () => {
  const { checkout, state } = await layout()
  await link(join(checkout, "README.md"), join(checkout, "copy.md"))
  expect(await hardLinkRefusal(checkout, [state])).toBeUndefined()
})

test("a checkout name hard linked to a file of protected state refuses the start, and names both", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  const refusal = await hardLinkRefusal(checkout, [state])
  expect(refusal).toContain(join(checkout, "leak"))
  expect(refusal).toContain(secret)
  expect(refusal).toContain("two names for one file")
})

test("a link to protected state is found even when the protected tree encloses the checkout", async () => {
  const { base, checkout, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  expect(await hardLinkRefusal(checkout, [base])).toContain(join(checkout, "leak"))
})

test("two checkout names for a file are not a link to protected state, even under an enclosing protected tree", async () => {
  const { base, checkout } = await layout()
  await link(join(checkout, "README.md"), join(checkout, "copy.md"))
  expect(await hardLinkRefusal(checkout, [base])).toBeUndefined()
})

test("a symbolic link from the checkout to protected state is not a second name for its file", async () => {
  const { checkout, state, secret } = await layout()
  await symlink(secret, join(checkout, "pointer"))
  expect(await hardLinkRefusal(checkout, [state])).toBeUndefined()
})

test("a checkout name linked to a file outside every protected tree is not refused", async () => {
  const { base, checkout, state } = await layout()
  const outside = join(base, "outside.txt")
  await writeFile(outside, "outside\n")
  await link(outside, join(checkout, "shared.txt"))
  expect(await hardLinkRefusal(checkout, [state])).toBeUndefined()
})

test("a protected name hard linked into a checkout subdirectory is found through the walk", async () => {
  const { checkout, state, secret } = await layout()
  await mkdir(join(checkout, "deep", "deeper"), { recursive: true })
  await link(secret, join(checkout, "deep", "deeper", "leak"))
  expect(await hardLinkRefusal(checkout, [state])).toContain(
    join(checkout, "deep", "deeper", "leak"),
  )
})

test("a protected tree that cannot be walked refuses the start plainly, as unchecked, and never reads as clear", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  const locked = join(state, "locked")
  await mkdir(locked)
  await chmod(locked, 0)
  try {
    await expect(hardLinkRefusal(checkout, [state])).rejects.toThrow(
      "could not be checked, so the role does not start",
    )
  } finally {
    await chmod(locked, READABLE_DIRECTORY_MODE)
  }
})
