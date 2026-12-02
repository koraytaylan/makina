import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { diagnosticsPath } from "../src/diagnostics.ts"
import {
  MAX_CACHED_PROOFS,
  MAX_PERSISTED_PROOFS,
  persistedProofDirectory,
} from "../src/proofCache.ts"
import { forEachSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { reusableProof, verifiedGate } from "../src/verifiedGate.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { checkoutFixture, execution, fixture } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

/** The test fills the proof cache twice over real checkouts; bun's 5 s default fails it on a loaded host. */
const PERSISTED_PROOF_TEST_TIMEOUT_MS = 30_000

/** Filling the persisted bound writes over a thousand proofs. */
const PERSISTED_BOUND_TEST_TIMEOUT_MS = 120_000
test(
  "a persisted proof survives losing the in-memory cache and a corrupt record is discarded",
  () =>
    withStateHome("makina-proof-state-", async () => {
      const h = await checkoutFixture(scratch)
      try {
        await h.run()
        const [record] = await readdir(persistedProofDirectory())
        expect(record).toBeDefined()
        const path = join(persistedProofDirectory(), String(record))
        expect(JSON.parse(await readFile(path, "utf8")).result.passed).toBe(true)
        // Overflowing the in-memory bound forgets this proof; the state home still holds it.
        await forEachSequentially(
          Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index),
          (index) =>
            verifiedGate({ name: `filler-${index}`, command: "true" }, h.root, () =>
              Promise.resolve(execution({ passed: true, output: "filler" })),
            ),
        )
        expect((await h.run())[0]?.reused).toBe(true)
        await writeFile(path, JSON.stringify({ key: "another key", result: { passed: true } }))
        await forEachSequentially(await readdir(persistedProofDirectory()), async (proof) => {
          if (proof !== record) {
            await rm(join(persistedProofDirectory(), proof))
          }
        })
        await forEachSequentially(
          Array.from({ length: MAX_CACHED_PROOFS }, (_, index) => index + MAX_CACHED_PROOFS),
          (index) =>
            verifiedGate({ name: `filler-${index}`, command: "true" }, h.root, () =>
              Promise.resolve(execution({ passed: true, output: "filler" })),
            ),
        )
        expect((await h.run())[0]?.reused).toBeUndefined()
        expect(await h.count()).toBe(2)
      } finally {
        await h.cleanup()
      }
    }),
  PERSISTED_PROOF_TEST_TIMEOUT_MS,
)

test(
  "persisted proofs are bounded, oldest first",
  () =>
    withStateHome("makina-proof-state-", async () => {
      const h = await checkoutFixture(scratch)
      try {
        const gateFor = (index: number): Gate => ({ name: `bounded-${index}`, command: "true" })
        await forEachSequentially(
          Array.from({ length: MAX_PERSISTED_PROOFS + 1 }, (_, index) => index),
          (index) =>
            verifiedGate(gateFor(index), h.root, () =>
              Promise.resolve(execution({ passed: true, output: `proof ${index}` })),
            ),
        )
        expect((await readdir(persistedProofDirectory())).length).toBe(MAX_PERSISTED_PROOFS)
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
