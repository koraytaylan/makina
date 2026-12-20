/** Run explicitly with bun test ./packages/core/test/verification.bench.ts. */
import { heapStats } from "bun:jsc"
import { expect, spyOn, test } from "bun:test"
import { mkdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { recordedPlanTierProofs } from "../src/planTierProofs.ts"
import { proofDigest } from "../src/proofDigest.ts"
import { mapBounded, mapSequentially } from "../src/sequential.ts"
import { SNAPSHOT_HASH_CONCURRENCY } from "../src/snapshotEntries.ts"
import type { Gate, Plan } from "../src/types.ts"
import { initTestRepository, removeScratchDirectories, scratchDirectories } from "./execution.ts"
import { taskFixture } from "./planFixture.ts"

const scratch = scratchDirectories("makina-proof-benchmark-")
const SMALL_CHECKOUT = 2000
const LARGE_CHECKOUT = 20_000
const VERY_LARGE_CHECKOUT = 100_000
const UNTRACKED = 100
const SIZE = 1024
const CHECKS = 5
const WARM_RUNS = 3
const CONCURRENT_CHECKOUTS = 2
const WIDTH = 8
const TIMEOUT_MS = 240_000
const RETAINED_PROMISE_LIMIT = 2048
const SETTLED = new Date("2020-01-01T00:00:00Z")

/** Sample while all lanes are still active, before a recursive worker could unwind. */
test("checkout workers release completed promises during a large scan", async () => {
  const items = Array.from({ length: VERY_LARGE_CHECKOUT }, (_, index) => index)
  const promises = () => {
    Bun.gc(true)
    return heapStats().objectTypeCounts.Promise ?? 0
  }
  const before = promises()
  let retained = Number.POSITIVE_INFINITY
  await mapBounded(items, SNAPSHOT_HASH_CONCURRENCY, (item) => Promise.resolve(item), {
    onDone(done) {
      if (done === items.length - SNAPSHOT_HASH_CONCURRENCY) {
        retained = promises() - before
      }
    },
  })
  process.stdout.write(`${JSON.stringify({ items: items.length, retained })}\n`)
  // Allow runtime bookkeeping, while catching a retained promise per file.
  expect(retained).toBeLessThan(RETAINED_PROMISE_LIMIT)
})

async function populate(root: string, folder: string, count: number, settled = false) {
  const dir = join(root, folder)
  await mkdir(dir)
  const bytes = "x".repeat(SIZE)
  await mapBounded(
    Array.from({ length: count }, (_, i) => String(i)),
    WIDTH,
    async (file) => {
      const path = join(dir, file)
      await writeFile(path, bytes)
      if (settled) {
        // Keep Git from reopening every file with an mtime as recent as the index.
        await utimes(path, SETTLED, SETTLED)
      }
    },
  )
}

async function seedCheckout(tracked: number, settled = false) {
  const root = await scratch()
  await initTestRepository(root)
  await populate(root, "src", tracked, settled)
  await commitAll(root, "test: seed tracked files")
  await populate(root, "new", UNTRACKED)
  return root
}

const GATES = Array.from({ length: CHECKS }, (_, i) => ({
  name: `check-${i}`,
  command: `test -s src/${i}`,
}))

async function sweep(root: string, gates: Gate[], signal: AbortSignal) {
  const started = performance.now()
  let baselineMs = 0
  const { results } = await runGatesApplyingFixes(gates, root, noop, {
    signal,
    rejectCheckoutChanges: true,
    readOnlyObservers: true,
    beforePass: async (onFile) => {
      const baseline = await checkoutSnapshot(root, signal, "task baseline", { onFile })
      baselineMs = Math.round(performance.now() - started)
      return baseline
    },
  })
  const wallMs = Math.round(performance.now() - started)
  const hits = results.filter((result) => result.reused).length
  const commandMs = results
    .filter((result) => !result.reused)
    .reduce((sum, result) => sum + (result.durationMs ?? 0), 0)
  const passed = results.filter((result) => result.passed).length
  return { passed, hits, wallMs, baselineMs, commandMs, hostMs: wallMs - commandMs }
}

async function measure(roots: string[], gates: Gate[], scope: string, tracked: number) {
  const reads = spyOn(await import("../src/journal.ts"), "journalTiming")
  const samples = roots.map((): number[] => [])
  try {
    const results = await mapSequentially(
      Array.from({ length: WARM_RUNS + 1 }, (_, i) => i),
      async (iteration) => {
        reads.mockClear()
        const started = performance.now()
        const timings = await mapBounded(roots, CONCURRENT_CHECKOUTS, (root, _, signal) =>
          sweep(root, gates, signal),
        )
        const batchMs = Math.round(performance.now() - started)
        const checkouts = roots.length
        return timings.map((timing, index) => {
          const stages = reads.mock.calls
            .filter(([type, root]) => type === "checkout.snapshot" && root === roots[index])
            .map((call) => call[3])
          const scans = stages.map((s) => s.stage)
          const parts = Object.fromEntries(
            ["gitMs", "pathsMs", "readMs", "frameMs"].map((key) => [
              key,
              Math.round(stages.reduce((sum, s) => sum + Number(s[key]), 0)),
            ]),
          )
          const inputEntries = reads.mock.calls
            .filter(([type, root]) => type === "proof.inputs" && root === roots[index])
            .reduce((count, call) => count + Number(call[3].entries), 0)
          const row = {
            inputEntries,
            tracked,
            scope,
            checkouts,
            index,
            iteration,
            scans,
            batchMs,
            ...timing,
            ...parts,
          }
          process.stdout.write(`${JSON.stringify(row)}\n`)
          if (iteration > 0) {
            samples[index]?.push(timing.wallMs)
          }
          return { hits: timing.hits, passed: timing.passed, scans }
        })
      },
    )
    for (const [index, times] of samples.entries()) {
      const warmMedianMs = times.sort((left, right) => left - right)[Math.floor(WARM_RUNS / 2)]
      const summary = { tracked, scope, checkouts: roots.length, index, warmMedianMs }
      process.stdout.write(`${JSON.stringify(summary)}\n`)
    }
    return results
  } finally {
    reads.mockRestore()
  }
}

async function measureEvidence(root: string, tracked: number) {
  const task = taskFixture()
  const gate = { name: "suite", command: "test -s src/0", inputs: ["src/**"] }
  const plan: Plan = {
    dir: root,
    relPath: ".",
    slug: "0001-benchmark",
    status: "todo",
    dependsOn: [],
    architecture: "Benchmark",
    scope: "Measure proofs",
    tasks: [task],
    checks: [gate],
  }
  const config = parseFactoryConfig("")
  const start = performance.now()
  const proofs = await recordedPlanTierProofs({ plan, task, config }, root)
  const missingMs = performance.now() - start
  const globStart = performance.now()
  await proofDigest(gate, root)
  const globMs = performance.now() - globStart
  process.stdout.write(`${JSON.stringify({ tracked, missingMs, globMs })}\n`)
  return proofs
}

function expectedSweeps(checkouts: number, cold: string[]) {
  const row = (hits: number, scans: string[]) =>
    Array.from({ length: checkouts }, () => ({ hits, passed: CHECKS, scans }))
  return [
    row(0, cold),
    ...Array.from({ length: WARM_RUNS }, () => row(CHECKS, ["task baseline", "acceptance"])),
  ]
}

const PROOF_SCANS = GATES.map(() => "proof")
const CHECKOUT_SIZES = [SMALL_CHECKOUT, LARGE_CHECKOUT, VERY_LARGE_CHECKOUT]
const DECLARED_SWEEPS = expectedSweeps(1, ["task baseline", ...PROOF_SCANS, "acceptance"])
const CHECKOUT_SWEEPS = expectedSweeps(1, ["task baseline", ...PROOF_SCANS])

// Give glob sweeps their own deadline. Include cleanup of 100,000 files in each test.
test.each(CHECKOUT_SIZES)(
  "measure individual files, whole-checkout and setup sweeps on %i tracked files",
  async (tracked) => {
    try {
      const root = await seedCheckout(tracked)
      const declared = GATES.map((gate, i) => ({ ...gate, inputs: [`src/${i}`] }))
      expect(await measure([root], declared, "declared", tracked)).toEqual(DECLARED_SWEEPS)
      expect(await measure([root], GATES, "checkout", tracked)).toEqual(CHECKOUT_SWEEPS)
      const prepared = GATES.map((gate) => ({
        ...gate,
        setup: [
          { name: "prepare", command: "test -d src" },
          { name: "validate", command: "test -s src/0" },
        ],
      }))
      expect(await measure([root], prepared, "setup", tracked)).toEqual(
        expectedSweeps(1, ["task baseline", "setup", "setup", ...PROOF_SCANS]),
      )
    } finally {
      await removeScratchDirectories()
    }
  },
  TIMEOUT_MS,
)

test.each(CHECKOUT_SIZES)(
  "measure recursive input sweeps on %i tracked files",
  async (tracked) => {
    try {
      const root = await seedCheckout(tracked)
      await populate(root, "test", CHECKS)
      await writeFile(join(root, "package.json"), "{}")
      const glob = (scope: string, extra: (i: number) => string[]) =>
        measure(
          [root],
          GATES.map((gate, i) => ({ ...gate, inputs: ["src/**", ...extra(i)] })),
          scope,
          tracked,
        )
      expect(await glob("broad", () => [])).toEqual(DECLARED_SWEEPS)
      expect(await glob("overlapping", (i) => [`new/${i}`])).toEqual(DECLARED_SWEEPS)
      expect(await glob("interleaved", (i) => ["package.json", `test/${i}`])).toEqual(
        DECLARED_SWEEPS,
      )
      expect(await measureEvidence(root, tracked)).toEqual([])
    } finally {
      await removeScratchDirectories()
    }
  },
  TIMEOUT_MS,
)

test(
  `measure settled cold and warm sweeps on ${SMALL_CHECKOUT} tracked files`,
  async () => {
    const root = await seedCheckout(SMALL_CHECKOUT, true)
    expect(await measure([root], GATES, "settled", SMALL_CHECKOUT)).toEqual(CHECKOUT_SWEEPS)
    const reads = spyOn(await import("../src/fsBoundedRead.ts"), "readSizedBytes")
    try {
      await checkoutSnapshot(root)
      const files = reads.mock.calls.length
      const buffers = new Set(reads.mock.calls.map((call) => call[3]))
      process.stdout.write(`${JSON.stringify({ files, buffers: buffers.size })}\n`)
      expect(files).toBe(SMALL_CHECKOUT + UNTRACKED)
      expect(buffers.has(undefined)).toBe(false)
      expect(buffers.size).toBeLessThanOrEqual(SNAPSHOT_HASH_CONCURRENCY)
    } finally {
      reads.mockRestore()
    }
  },
  TIMEOUT_MS,
)

test(
  "measure concurrent cold and warm sweeps in independent checkouts",
  async () => {
    try {
      const roots = await mapSequentially(
        Array.from({ length: CONCURRENT_CHECKOUTS }, () => LARGE_CHECKOUT),
        (tracked) => seedCheckout(tracked),
      )
      const concurrent = await measure(roots, GATES, "concurrent", LARGE_CHECKOUT)
      expect(concurrent).toEqual(
        expectedSweeps(CONCURRENT_CHECKOUTS, ["task baseline", ...PROOF_SCANS]),
      )
    } finally {
      await removeScratchDirectories()
    }
  },
  TIMEOUT_MS,
)
