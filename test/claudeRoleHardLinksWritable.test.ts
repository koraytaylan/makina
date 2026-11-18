import { expect, test } from "bun:test"
import { link, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { hardLinkRefusal } from "../src/claude/roleHardLinks.ts"
import { checkOf, layout } from "./claudeRoleHardLinksFixture.ts"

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
  const { checkout, secret } = await layout()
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
  const { base, checkout, state, secret } = await layout()
  // A name outside the protected trees makes the writable walk necessary.
  await link(secret, join(base, "token-elsewhere"))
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

test("a protected tree inside another protected tree is read once, so its entries count once against the bound", async () => {
  const { checkout, state } = await layout()
  const roles = join(state, "roles")
  await mkdir(roles)
  await writeFile(join(roles, "role.json"), "{}\n")
  // The state tree lists two entries and the roles tree inside it one.
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state, roles],
        stateTrees: [state, roles],
        maxEntries: 3,
      }),
    ),
  ).toBeUndefined()
})

test("a writable tree over the bound does not refuse the start when every protected name is already seen", async () => {
  const { checkout, state, cache } = await layout()
  await writeFile(join(cache, "one.md"), "one\n")
  await writeFile(join(cache, "two.md"), "two\n")
  await writeFile(join(cache, "three.md"), "three\n")
  expect(
    await hardLinkRefusal(
      checkOf(checkout, {
        protectedPaths: [state],
        stateTrees: [state],
        writableTrees: [checkout, cache],
        maxEntries: 4,
      }),
    ),
  ).toBeUndefined()
})

test("a writable tree with more entries than the bound still refuses the start as unchecked when a protected file has an unseen name", async () => {
  const { base, checkout, state, cache, secret } = await layout()
  await link(secret, join(base, "token-elsewhere"))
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

test("a planning checkout's file linked to a package cache outside every walked tree does not refuse the start", async () => {
  const { base, checkout, state } = await layout()
  const planning = join(state, "planning", "repo", "batch")
  await mkdir(join(planning, "node_modules"), { recursive: true })
  await mkdir(join(base, "package-cache"))
  await writeFile(join(base, "package-cache", "index.js"), "module\n")
  await link(join(base, "package-cache", "index.js"), join(planning, "node_modules", "index.js"))
  const check = checkOf(checkout, { protectedPaths: [state], stateTrees: [state] })
  expect(await hardLinkRefusal(check)).toContain("a file of role state has 2 names")
  expect(await hardLinkRefusal({ ...check, hostCheckoutTrees: [planning] })).toBeUndefined()
})

test("a planning checkout's file with a second name in a writable tree still refuses the start", async () => {
  const { checkout, state } = await layout()
  const planning = join(state, "planning", "repo", "batch")
  await mkdir(planning, { recursive: true })
  await writeFile(join(planning, "PLAN.md"), "plan\n")
  await link(join(planning, "PLAN.md"), join(checkout, "plan-copy.md"))
  const refusal = await hardLinkRefusal(
    checkOf(checkout, {
      protectedPaths: [state],
      stateTrees: [state],
      hostCheckoutTrees: [planning],
    }),
  )
  expect(refusal).toContain(join(checkout, "plan-copy.md"))
  expect(refusal).toContain("is a second name for a protected file")
})

test("an aborted walk rejects with the abort's reason, never as an unchecked tree or a clear one", async () => {
  const { base, checkout, state, secret } = await layout()
  await link(secret, join(base, "token-elsewhere"))
  const controller = new AbortController()
  const reason = new Error("start cancelled")
  controller.abort(reason)
  const rejection = await hardLinkRefusal(
    checkOf(checkout, { protectedPaths: [state], stateTrees: [state] }),
    controller.signal,
  ).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(rejection).toBe(reason)
})
