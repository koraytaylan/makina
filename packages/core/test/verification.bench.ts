/** Run explicitly with bun test ./packages/core/test/verification.bench.ts. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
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
const WIDTH = 8
const TIMEOUT_MS = 240_000

async function populate(root: string, folder: string, count: number) {
  const dir = join(root, folder)
  await mkdir(dir)
  const bytes = "x".repeat(SIZE)
  await mapBounded(
    Array.from({ length: count }, (_, i) => String(i)),
    WIDTH,
    (file) => writeFile(join(dir, file), bytes),
  )
}

async function measure(root: string, gates: Gate[], scope: string, tracked: number) {
  const reads = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutSnapshot")
  try {
    return await mapSequentially(
      Array.from({ length: WARM_RUNS + 1 }, (_, i) => i),
      async (iteration) => {
        reads.mockClear()
        const started = performance.now()
        let baselineMs = 0
        const { results } = await runGatesApplyingFixes(gates, root, noop, {
          rejectCheckoutChanges: true,
          readOnlyObservers: true,
          beforePass: async () => {
            const baseline = await checkoutSnapshot(root, undefined, "task baseline")
            baselineMs = Math.round(performance.now() - started)
            return baseline
          },
        })
        const wallMs = Math.round(performance.now() - started)
        const hits = results.filter((result) => result.reused).length
        const commandMs = results
          .filter((result) => !result.reused)
          .reduce((sum, result) => sum + (result.durationMs ?? 0), 0)
        const scans = reads.mock.calls.map((call) => call[2])
        process.stdout.write(
          `${JSON.stringify({ tracked, scope, iteration, hits, scans, wallMs, baselineMs, commandMs, hostMs: wallMs - commandMs })}\n`,
        )
        return { hits, passed: results.filter((result) => result.passed).length }
      },
    )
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

test.each([SMALL_CHECKOUT, LARGE_CHECKOUT, VERY_LARGE_CHECKOUT])(
  "measure cold and warm task gate sweeps on %i tracked files",
  async (tracked) => {
    // Removing 100,000 files can exceed the default afterEach timeout.
    try {
      const root = await scratch()
      await initTestRepository(root)
      await populate(root, "src", tracked)
      await commitAll(root, "test: seed tracked files")
      await populate(root, "new", UNTRACKED)
      const gates = Array.from({ length: CHECKS }, (_, i) => ({
        name: `check-${i}`,
        command: `test -s src/${i}`,
      }))
      const declared = await measure(
        root,
        gates.map((gate, i) => ({ ...gate, inputs: [`src/${i}`] })),
        "declared",
        tracked,
      )
      const checkout = await measure(root, gates, "checkout", tracked)
      const expected = [
        { hits: 0, passed: CHECKS },
        ...Array.from({ length: WARM_RUNS }, () => ({ hits: CHECKS, passed: CHECKS })),
      ]
      const prepared = await measure(
        root,
        gates.map((gate) => ({
          ...gate,
          setup: [
            { name: "prepare", command: "test -d src" },
            { name: "validate", command: "test -s src/0" },
          ],
        })),
        "setup",
        tracked,
      )
      expect(prepared).toEqual(expected)
      expect(declared).toEqual(expected)
      expect(checkout).toEqual(expected)
      expect(await measureEvidence(root, tracked)).toEqual([])
    } finally {
      await removeScratchDirectories()
    }
  },
  TIMEOUT_MS,
)
