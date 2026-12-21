import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { diagnosticsPath } from "../src/diagnostics.ts"
import {
  cachedProof,
  MAX_CACHED_PROOFS,
  MAX_PERSISTED_PROOFS,
  PERSISTED_PROOF_LOW_WATER,
  persistedProofDirectory,
  proofKey,
  storeProof,
} from "../src/proofCache.ts"
import { forEachSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { verificationRegistry } from "../src/verificationRegistry.ts"
import { reusableProof, verifiedGate } from "../src/verifiedGate.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import {
  checkoutFixture,
  execution,
  fixture,
  SHORT_PROOF_TIMEOUT_MS,
} from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

/** Filling the persisted bound writes over a thousand proofs. */
const PERSISTED_BOUND_TEST_TIMEOUT_MS = 30_000
/** Number of oldest proofs pruned when exceeding {@link MAX_PERSISTED_PROOFS}. */
const EVICTED_ON_PRUNE = MAX_PERSISTED_PROOFS + 1 - PERSISTED_PROOF_LOW_WATER

/** The proofs a restarted host reads back beyond what its in-memory cache may hold. */
const READ_BACK_OVERFLOW = 8

/**
 * Store `count` passing filler proofs under keys numbered from `first`, through the store every proven gate goes
 * through, so they take their turn in the in-memory and persisted bounds without a checkout digest each.
 */
function storeFillers(first: number, count: number): Promise<void> {
  return forEachSequentially(
    Array.from({ length: count }, (_, index) => first + index),
    (index) => storeProof(proofKey(`filler-${index}`, true), { passed: true, output: "filler" }),
  )
}

test("a persisted proof survives losing the in-memory cache and a corrupt record is discarded", () =>
  withStateHome("makina-proof-state-", async () => {
    const h = await checkoutFixture(scratch)
    try {
      await h.run()
      const [record] = await readdir(persistedProofDirectory())
      expect(record).toBeDefined()
      const path = join(persistedProofDirectory(), String(record))
      expect(JSON.parse(await readFile(path, "utf8")).result.passed).toBe(true)
      // Overflowing the in-memory bound forgets this proof; the state home still holds it.
      await storeFillers(0, MAX_CACHED_PROOFS)
      expect((await h.run())[0]?.reused).toBe(true)
      await writeFile(path, JSON.stringify({ key: "another key", result: { passed: true } }))
      await forEachSequentially(await readdir(persistedProofDirectory()), async (proof) => {
        if (proof !== record) {
          await rm(join(persistedProofDirectory(), proof))
        }
      })
      await storeFillers(MAX_CACHED_PROOFS, MAX_CACHED_PROOFS)
      expect((await h.run())[0]?.reused).toBeUndefined()
      expect(await h.count()).toBe(2)
    } finally {
      await h.cleanup()
    }
  }))

test(
  "persisted proofs are bounded with hysteresis, oldest first",
  () =>
    withStateHome("makina-proof-state-", async () => {
      const h = await checkoutFixture(scratch)
      try {
        const gateFor = (index: number): Gate => ({ name: `bounded-${index}`, command: "true" })
        await verifiedGate(gateFor(0), h.root, () =>
          Promise.resolve(execution({ passed: true, output: "proof 0" })),
        )
        await storeFillers(0, EVICTED_ON_PRUNE - 1)
        await verifiedGate(gateFor(1), h.root, () =>
          Promise.resolve(execution({ passed: true, output: "proof 1" })),
        )
        await storeFillers(EVICTED_ON_PRUNE - 1, PERSISTED_PROOF_LOW_WATER - 1)
        expect((await readdir(persistedProofDirectory())).length).toBe(PERSISTED_PROOF_LOW_WATER)
        // A write below MAX_PERSISTED_PROOFS does not re-prune.
        await storeFillers(MAX_PERSISTED_PROOFS, 1)
        expect((await readdir(persistedProofDirectory())).length).toBe(
          PERSISTED_PROOF_LOW_WATER + 1,
        )
        // Neither is in the in-memory cache any more: only the oldest left the state home.
        expect((await reusableProof(gateFor(0), h.root)).proof).toBeUndefined()
        expect((await reusableProof(gateFor(1), h.root)).proof).toBeDefined()
      } finally {
        await h.cleanup()
      }
    }),
  PERSISTED_BOUND_TEST_TIMEOUT_MS,
)

test("an unwritable state home never fails a passing proof; the persistence failure is recorded", () =>
  withStateHome("makina-proof-state-", async () => {
    const h = await checkoutFixture(scratch)
    // A regular file where the proof store belongs makes every persistence attempt fail.
    await mkdir(dirname(persistedProofDirectory()), { recursive: true })
    await writeFile(persistedProofDirectory(), "not a directory")
    try {
      const [result] = await h.run()
      expect(result?.passed).toBe(true)
      expect((await h.run())[0]?.reused).toBe(true)
      expect(await readFile(diagnosticsPath(), "utf8")).toContain("proof persistence failed")
    } finally {
      await h.cleanup()
    }
  }))

test("the proof cache evicts the least recently used proof, keeping frequently reused ones", async () => {
  const h = await fixture(scratch)
  const gateFor = (index: number): Gate => ({ ...h.gate, command: `true # ${index}` })
  const executed: number[] = []
  const prove = (index: number) =>
    verifiedGate(gateFor(index), h.root, () => {
      executed.push(index)
      return Promise.resolve(execution({ passed: true, output: `proof ${index}` }))
    })
  const halfway = MAX_CACHED_PROOFS / 2
  const indexes = Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index)
  const proveEach = (batch: number[]) =>
    forEachSequentially(batch, async (index) => {
      await prove(index)
    })
  await proveEach(indexes.slice(0, halfway + 1))
  expect((await prove(0)).reused).toBe(true)
  await proveEach(indexes.slice(halfway + 1))
  expect((await prove(0)).reused).toBe(true)
  // One more proof overflows the bound: the oldest proof never read again goes first.
  await prove(MAX_CACHED_PROOFS)
  // Persisted proofs would restore an evicted one; this test observes the in-memory bound.
  await rm(persistedProofDirectory(), { recursive: true, force: true })
  executed.length = 0
  expect((await prove(0)).reused).toBe(true)
  expect((await prove(2)).reused).toBe(true)
  expect((await prove(1)).reused).toBeUndefined()
  expect(executed).toEqual([1])
})

test("proofs read back from the state home stay within the in-memory bound, least recently read first out", () =>
  withStateHome("makina-proof-state-", async () => {
    const count = MAX_CACHED_PROOFS + READ_BACK_OVERFLOW
    await storeFillers(0, count)
    // A restarted host: the state home holds every proof and the in-memory cache none.
    const { cache } = verificationRegistry()
    cache.clear()
    await forEachSequentially(
      Array.from({ length: count }, (_, index) => index),
      async (index) => {
        expect(await cachedProof([proofKey(`filler-${index}`, true)])).toBeDefined()
      },
    )
    expect(cache.size).toBe(MAX_CACHED_PROOFS)
    expect(cache.has(proofKey(`filler-${READ_BACK_OVERFLOW - 1}`, true))).toBe(false)
    expect(cache.has(proofKey(`filler-${READ_BACK_OVERFLOW}`, true))).toBe(true)
  }))

test("persisted proofs predating the current proof key cannot authorize a gate", () =>
  withStateHome("makina-proof-state-", async () => {
    const h = await fixture(scratch)
    const { digest } = await reusableProof(h.gate, h.root)
    expect(digest).toBeDefined()
    await storeProof(`unchecked:${digest}`, { passed: true, output: "obsolete" })
    await storeProof(`v2:checked:${digest}`, { passed: true, output: "obsolete" })
    await storeProof(`v3:checked:${digest}`, { passed: true, output: "obsolete" })
    await storeProof(`v4:unchecked:${digest}`, { passed: true, output: "obsolete" })
    await storeProof(`v6:checked:${digest}`, { passed: true, output: "obsolete" })
    expect((await reusableProof(h.gate, h.root)).proof).toBeUndefined()
    verificationRegistry().cache.clear()
    expect((await h.run())[0]?.reused).toBeUndefined()
    expect(await h.count()).toBe("x")
  }))

test("proofs remain distinct by name, scope, command, input closure, correction, deadline and ordered setup", async () => {
  const { root, gate } = await fixture(scratch)
  const first = { name: "first", command: "echo first" }
  const second = { name: "second", command: "echo second" }
  const original = { ...gate, setup: [first, second] }
  await verifiedGate(original, root, () =>
    Promise.resolve(execution({ passed: true, output: "original proof" })),
  )
  expect((await reusableProof(original, root)).proof?.passed).toBe(true)
  const variations: Partial<Gate>[] = [
    { name: "alias" },
    { scope: "integration" },
    { command: "cat input" },
    { inputs: ["input"] },
    { fix: "echo correction" },
    { timeoutMs: SHORT_PROOF_TIMEOUT_MS },
    { setup: [second, first] },
    { setup: [{ ...first, name: "renamed" }, second] },
    { setup: [{ ...first, command: "echo changed" }, second] },
  ]
  await forEachSequentially(variations, async (variation) => {
    expect((await reusableProof({ ...original, ...variation }, root)).proof).toBeUndefined()
  })
})
