import { expect, test } from "bun:test"
import { chmod, link, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hardLinkRefusal, type LinkCheck } from "../src/claude/roleHardLinks.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-hard-links-")
/** The mode an unreadable test directory gets back, so the fixture can be removed. */
const READABLE_DIRECTORY_MODE = 0o755

/**
 * A checkout, a protected state tree with its bridge token, a plugin code tree with one file, a writable cache beside
 * the checkout (a declared toolchain's tree), and a read-only pinned tree inside that cache. All paths are canonical.
 */
async function layout() {
  const base = await realpath(await scratch())
  const checkout = join(base, "checkout")
  const state = join(base, "state")
  const code = join(base, "code")
  const cache = join(base, "cache")
  const pinned = join(cache, "pinned")
  await mkdir(checkout)
  await mkdir(state)
  await mkdir(code)
  await mkdir(pinned, { recursive: true })
  await writeFile(join(checkout, "README.md"), "readme\n")
  const secret = join(state, "bridge-token")
  await writeFile(secret, "secret\n")
  const tool = join(code, "tool.js")
  await writeFile(tool, "tool\n")
  return { base, checkout, state, code, cache, pinned, secret, tool }
}

/**
 * The check of a role whose checkout is its only writable tree and its Git directory, unless the overrides name
 * others. Protected trees are directory masks unless a path is a file.
 */
function checkOf(
  checkout: string,
  overrides: Partial<LinkCheck> & Pick<LinkCheck, "protectedPaths">,
): LinkCheck {
  return {
    stateTrees: [],
    roleTrees: [checkout],
    writableTrees: [checkout],
    unwritableTrees: [],
    ...overrides,
  }
}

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

test("a protected file with a normal link count is refused when a second name lies in a declared writable tree", async () => {
  const { checkout, state, code, cache, tool } = await layout()
  await link(tool, join(cache, "tool-copy.js"))
  const refusal = await hardLinkRefusal(
    checkOf(checkout, {
      protectedPaths: [state, code],
      stateTrees: [state],
      writableTrees: [checkout, cache],
    }),
  )
  expect(refusal).toContain(join(cache, "tool-copy.js"))
  expect(refusal).toContain("is a second name for a protected file (plugin code)")
  expect(refusal).toContain(
    "install the checkout's dependencies with `bun install --backend copyfile`",
  )
  expect(refusal?.split("\n")).toHaveLength(1)
})

test("a protected file hard linked deep inside a declared writable tree refuses the start", async () => {
  const { checkout, state, secret, cache } = await layout()
  await mkdir(join(cache, "a", "b"), { recursive: true })
  await link(secret, join(cache, "a", "b", "leak"))
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, cache],
      }),
    ),
  ).toContain(join(cache, "a", "b", "leak"))
})

test("a second name for protected code inside a read-only pinned tree is not a writable name, and the role starts", async () => {
  const { checkout, state, code, cache, pinned, tool } = await layout()
  await link(tool, join(pinned, "tool-copy.js"))
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state, code],
        stateTrees: [state],
        writableTrees: [checkout, cache],
        unwritableTrees: [pinned],
      }),
    ),
  ).toBeUndefined()
})

test("a state file with a name in a read-only pinned tree is not seen by the check, so the role does not start", async () => {
  const { checkout, state, cache, pinned, secret } = await layout()
  await link(secret, join(pinned, "leak"))
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, cache],
        unwritableTrees: [pinned],
      }),
    ),
  ).toContain("a file of role state has 2 names")
})

test("a protected file mask hides only its own path, so a second name for it in a writable tree is refused", async () => {
  const { checkout, state, secret } = await layout()
  await link(secret, join(checkout, "token-copy"))
  expect(
    await hardLinkRefusal(checkOf(checkout, { protectedPaths: [secret], stateTrees: [secret] })),
  ).toContain(join(checkout, "token-copy"))
})

test("a protected directory enclosing the checkout masks its other names, so a checkout name for one of them is refused", async () => {
  const { base, checkout } = await layout()
  const shared = join(base, "shared.txt")
  await writeFile(shared, "shared\n")
  await link(shared, join(checkout, "shared-copy.txt"))
  expect(await hardLinkRefusal(checkOf(checkout, { protectedPaths: [base] }))).toContain(
    join(checkout, "shared-copy.txt"),
  )
})

test("a protected directory enclosing the checkout leaves its checkout names visible, and the role starts", async () => {
  const { base, checkout } = await layout()
  await link(join(checkout, "README.md"), join(checkout, "alias.md"))
  expect(await hardLinkRefusal(checkOf(checkout, { protectedPaths: [base] }))).toBeUndefined()
})

test("a writable tree that does not exist is nothing to check, and the role starts", async () => {
  const { base, checkout, state } = await layout()
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, join(base, "absent")],
      }),
    ),
  ).toBeUndefined()
})

test("a walk over more entries than its bound refuses the start as unchecked", async () => {
  const { checkout, state } = await layout()
  await writeFile(join(checkout, "two.md"), "two\n")
  await writeFile(join(checkout, "three.md"), "three\n")
  await expect(
    hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        maxEntries: 2,
      }),
    ),
  ).rejects.toThrow("could not be checked, so the role does not start")
})

test("a read-only tree with more entries than the bound does not refuse the start", async () => {
  const { checkout, state, cache, pinned } = await layout()
  await writeFile(join(pinned, "one.md"), "one\n")
  await writeFile(join(pinned, "two.md"), "two\n")
  await writeFile(join(pinned, "three.md"), "three\n")
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, cache],
        unwritableTrees: [pinned],
        maxEntries: 3,
      }),
    ),
  ).toBeUndefined()
})

test("a writable tree with more entries than the bound still refuses the start as unchecked", async () => {
  const { checkout, state, cache } = await layout()
  await writeFile(join(cache, "one.md"), "one\n")
  await writeFile(join(cache, "two.md"), "two\n")
  await writeFile(join(cache, "three.md"), "three\n")
  await expect(
    hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, cache],
        maxEntries: 4,
      }),
    ),
  ).rejects.toThrow("could not be checked, so the role does not start")
})
