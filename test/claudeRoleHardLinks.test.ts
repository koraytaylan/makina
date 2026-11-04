import { expect, test } from "bun:test"
import { chmod, link, mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hardLinkRefusal } from "../src/claude/roleHardLinks.ts"
import { checkOf, layout } from "./claudeRoleHardLinksFixture.ts"

/** The mode an unreadable test directory gets back, so the fixture can be removed. */
const READABLE_DIRECTORY_MODE = 0o755

test("a checkout with no second name for protected state starts", async () => {
  const { checkout, state } = await layout()
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toBeUndefined()
})

test("two names for one file inside the checkout are its own, and the role starts", async () => {
  const { checkout, state } = await layout()
  await link(join(checkout, "README.md"), join(checkout, "copy.md"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toBeUndefined()
})

test("a checkout name hard linked to a file of protected state refuses the start, naming only the writable name", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  const refusal = await hardLinkRefusal(
    checkOf(checkout, { protectedPaths: [state], stateTrees: [state] }),
  )
  expect(refusal).toContain(join(checkout, "leak"))
  expect(refusal).toContain("is a second name for a protected file")
  expect(refusal).toContain("remove the name")
  expect(refusal).not.toContain("copyfile")
  expect(refusal).not.toContain(secret)
})

test("a link to protected state is found when the protected tree encloses the checkout", async () => {
  const { base, checkout, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [base], stateTrees: [base] })),
  ).toContain(join(checkout, "leak"))
})

test("two checkout names for a file are not a link to protected state, even under an enclosing protected tree", async () => {
  const { base, checkout } = await layout()
  await link(join(checkout, "README.md"), join(checkout, "copy.md"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [base], stateTrees: [base] })),
  ).toBeUndefined()
})

test("a symbolic link from the checkout to protected state is not a second name for its file", async () => {
  const { checkout, state, secret } = await layout()
  await symlink(secret, join(checkout, "pointer"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toBeUndefined()
})

test("a checkout name linked to a file outside every protected tree is not refused", async () => {
  const { base, checkout, state } = await layout()
  const outside = join(base, "outside.txt")
  await writeFile(outside, "outside\n")
  await link(outside, join(checkout, "shared.txt"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toBeUndefined()
})

test("a protected name hard linked into a checkout subdirectory is found through the walk", async () => {
  const { checkout, state, secret } = await layout()
  await mkdir(join(checkout, "deep", "deeper"), { recursive: true })
  await link(secret, join(checkout, "deep", "deeper", "leak"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toContain(join(checkout, "deep", "deeper", "leak"))
})

test("a protected tree that cannot be walked refuses the start plainly, as unchecked, and never reads as clear", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(checkout, "leak"))
  const locked = join(state, "locked")
  await mkdir(locked)
  await chmod(locked, 0)
  try {
    await expect(
      hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
    ).rejects.toThrow("could not be checked, so the role does not start")
  } finally {
    await chmod(locked, READABLE_DIRECTORY_MODE)
  }
})

test("a file of protected state with a second name outside the checked trees refuses the start", async () => {
  const { base, checkout, state, secret } = await layout()
  const outside = join(base, "outside-leak")
  await link(secret, outside)
  const refusal = await hardLinkRefusal(
    checkOf(checkout, { protectedPaths: [state], stateTrees: [state] }),
  )
  expect(refusal).toContain("a file of role state has 2 names")
  expect(refusal).not.toContain(outside)
  expect(refusal).not.toContain(secret)
})

test("protected state linked to a second name inside its own tree is accounted for, and the role starts", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(state, "alias"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })),
  ).toBeUndefined()
})

test("protected code linked to a second name inside another protected tree is accounted for, and the role starts", async () => {
  const { checkout, state, code, secret } = await layout()
  await link(secret, join(code, "copy"))
  expect(
    await hardLinkRefusal(
      checkOf(checkout, { protectedPaths: [state, code], stateTrees: [state] }),
    ),
  ).toBeUndefined()
})
