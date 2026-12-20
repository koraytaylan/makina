import { expect, spyOn, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { reusableProof, verifiedGate } from "../src/verifiedGate.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"
import {
  execution,
  fixture,
  SHA256_HEX_LENGTH,
  SHA256_HEX_PATTERN,
} from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

test("a stop during the final input read leaves no reusable proof", async () => {
  const { gate, root } = await fixture(scratch)
  const controller = new AbortController()
  const reason = new Error("stopped during input revalidation")
  const digests = await import("../src/proofDigest.ts")
  const read = digests.proofDigest
  const finalRead = spyOn(digests, "proofDigest").mockImplementationOnce(async (...args) => {
    const digest = await read(...args)
    controller.abort(reason)
    return digest
  })
  try {
    await expect(
      verifiedGate(gate, root, async () => execution({ passed: true, output: "passed" }), {
        signal: controller.signal,
      }),
    ).rejects.toBe(reason)
    expect((await reusableProof(gate, root)).proof).toBeUndefined()
  } finally {
    finalRead.mockRestore()
  }
})

test.each(["lookup", "verify"] as const)(
  "a stop during a cache hit cancels %s without changing the saved proof",
  async (mode) => {
    const { gate, root, run, count } = await fixture(scratch)
    await run()
    const controller = new AbortController()
    const reason = new Error("stopped during proof lookup")
    const cache = await import("../src/proofCache.ts")
    const read = cache.cachedProof
    const hit = spyOn(cache, "cachedProof").mockImplementationOnce(async (keys) => {
      const proof = await read(keys)
      controller.abort(reason)
      return proof
    })
    try {
      const options = { signal: controller.signal }
      let pending: Promise<unknown>
      if (mode === "lookup") {
        pending = reusableProof(gate, root, options)
      } else {
        pending = verifiedGate(gate, root, () => Promise.reject(new Error("gate ran")), options)
      }
      await expect(pending).rejects.toBe(reason)
      expect((await reusableProof(gate, root)).proof?.reused).toBe(true)
      expect(await count()).toBe("x")
    } finally {
      hit.mockRestore()
    }
  },
)

test("a failed queue notice cannot prevent cancellation of one waiter or end the owner's proof", async () => {
  const h = await fixture(scratch)
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const running = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await within(active, "the first proof to start")
  const controller = new AbortController()
  const queued = Promise.withResolvers<void>()
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => Promise.reject(new Error("must not execute")),
    {
      signal: controller.signal,
      onProofWait() {
        queued.resolve()
        throw new Error("notice unavailable")
      },
    },
  )
  await within(queued.promise, "the shared proof wait")
  controller.abort(new Error("cancel waiting proof"))
  await expect(waiting).rejects.toThrow("cancel waiting proof")
  complete({ passed: true, output: "real proof" })
  expect((await running).passed).toBe(true)
  await expect(
    verifiedGate(h.gate, h.root, () => Promise.reject(new Error("must not execute")), {
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancel waiting proof")
})

test("an owner's cancellation never fails a live waiter, which proves the gate itself", async () => {
  const h = await fixture(scratch)
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const owner = new AbortController()
  const running = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        owner.signal.addEventListener("abort", () =>
          resolve(execution({ passed: false, output: "gate interrupted" })),
        )
      })
    },
    { signal: owner.signal },
  )
  await within(active, "the first proof to start")
  const waiter = new AbortController()
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "waiter proof" })),
    { signal: waiter.signal },
  )
  owner.abort(new Error("owner cancelled"))
  await expect(running).rejects.toThrow("owner cancelled")
  expect(await waiting).toMatchObject({ passed: true, output: "waiter proof" })
  const reused = await verifiedGate(h.gate, h.root, () =>
    Promise.reject(new Error("must reuse the waiter's proof")),
  )
  expect(reused.reused).toBe(true)
})

test("reusableProof returns its digest, which verifiedGate uses only for the first lookup", async () => {
  const h = await fixture(scratch)
  await writeFile(join(h.root, "config"), "settings")
  const miss = await reusableProof(h.gate, h.root)
  expect(miss.proof).toBeUndefined()
  expect(miss.digest).toMatch(SHA256_HEX_PATTERN)
  await symlink(join(h.root, "input"), join(h.root, "linked"))
  expect(await reusableProof({ ...h.gate, inputs: ["linked"] }, h.root)).toEqual({})
  expect(await reusableProof({ ...h.gate, inputs: undefined }, h.root)).toEqual({})
  // A stale precomputed digest is never trusted after execution: the recomputed check fails closed.
  const stale = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "stale proof" })),
    { precomputedDigest: "0".repeat(SHA256_HEX_LENGTH) },
  )
  expect(stale.passed).toBe(false)
  expect(stale.output).toContain("Declared verification inputs changed during execution")
  const proved = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "fresh proof" })),
    { precomputedDigest: miss.digest },
  )
  expect(proved).toMatchObject({ passed: true, output: "fresh proof" })
  const hit = await reusableProof(h.gate, h.root)
  expect(hit).toMatchObject({ digest: miss.digest, proof: { passed: true, reused: true } })
})

test("inputs changing under a gate with byte-bounded output keep one failure identity across timing widths", async () => {
  const h = await fixture(scratch)
  h.gate.inputs = ["input"]
  // More than the 64 KiB evidence bound on one line, then a duration whose width grows
  // with the input, which this gate also mutates so every run changes its own inputs.
  h.gate.command =
    "head -c 70000 /dev/zero | tr '\\0' a; printf '\\ntook 1'; head -c \"$(wc -c < input)\" /dev/zero | tr '\\0' 0; printf ' ms\\n'; printf grow >> input"
  const [first] = await h.run()
  const [second] = await h.run()
  expect(first?.passed).toBe(false)
  expect(first?.output).toContain("earlier bytes omitted")
  expect(first?.output).toContain("Declared verification inputs changed during execution")
  expect(first?.output).not.toBe(second?.output)
  expect(first?.fingerprint).toMatch(SHA256_HEX_PATTERN)
  expect(second?.fingerprint).toBe(first?.fingerprint)
})

test("a caller retrying after a pending proof recomputes its digest rather than reusing the precomputed one", async () => {
  const h = await fixture(scratch)
  await writeFile(join(h.root, "config"), "settings")
  const { digest } = await reusableProof(h.gate, h.root, { checked: true })
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const running = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await within(active, "the first proof to start")
  let waiterExecuted = false
  const waiting = verifiedGate(
    h.gate,
    h.root,
    () => {
      waiterExecuted = true
      return Promise.resolve(execution({ passed: true, output: "waiter proof of edited inputs" }))
    },
    { checked: true, precomputedDigest: digest },
  )
  // The owner's proof covers the original inputs; the waiter must notice the edit.
  await writeFile(join(h.root, "config"), "edited")
  complete({ passed: true, output: "owner proof" })
  // The owner observes its inputs changed during execution and fails closed; the checked
  // waiter only waited for it to settle and then proves the edited inputs itself.
  expect((await running).passed).toBe(false)
  expect(await waiting).toMatchObject({ passed: true, output: "waiter proof of edited inputs" })
  expect(waiterExecuted).toBe(true)
})
