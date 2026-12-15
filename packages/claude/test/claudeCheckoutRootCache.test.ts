import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { cachedCheckoutRoot, invalidateCheckoutRootCache } from "../src/checkoutRootCache.ts"

const scratch = scratchDirectories("makina-checkout-root-cache-")

afterEach(() => invalidateCheckoutRootCache())

describe("cachedCheckoutRoot", () => {
  test("caches checkout roots across calls and clears entries on invalidateCheckoutRootCache", async () => {
    const repo = await scratch()
    await initTestRepository(repo)
    const canonicalRepo = await realpath(repo)
    const sub = join(repo, "packages", "sub")
    await mkdir(sub, { recursive: true })

    expect(await cachedCheckoutRoot(sub)).toBe(canonicalRepo)

    // Initializing a nested repository under `sub` stays hidden until invalidation or TTL expiry.
    await gitOk(sub, ["init", "-q"])
    const canonicalSub = await realpath(sub)
    expect(await cachedCheckoutRoot(sub)).toBe(canonicalRepo)

    invalidateCheckoutRootCache(sub)
    expect(await cachedCheckoutRoot(sub)).toBe(canonicalSub)
  })
})
