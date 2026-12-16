/** Run explicitly with bun test ./packages/core/test/verification.bench.ts. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { mapBounded, mapSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-proof-benchmark-")
const SMALL_CHECKOUT = 2000
const LARGE_CHECKOUT = 20_000
const UNTRACKED = 100
const SIZE = 1024
const CHECKS = 5
const WARM_RUNS = 3
const WIDTH = 8
const TIMEOUT_MS = 60_000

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
  return await mapSequentially(
    Array.from({ length: WARM_RUNS + 1 }, (_, i) => i),
    async (iteration) => {
      const started = performance.now()
      let baselineMs = 0
      const { results } = await runGatesApplyingFixes(gates, root, noop, {
        rejectCheckoutChanges: true,
        readOnlyObservers: true,
        beforePass: async () => {
          const baseline = await checkoutSnapshot(root)
          baselineMs = Math.round(performance.now() - started)
          return baseline
        },
      })
      const wallMs = Math.round(performance.now() - started)
      const hits = results.filter((result) => result.reused).length
      const commandMs = results
        .filter((result) => !result.reused)
        .reduce((sum, result) => sum + (result.durationMs ?? 0), 0)
      process.stdout.write(
        `${JSON.stringify({ tracked, scope, iteration, hits, wallMs, baselineMs, commandMs, hostMs: wallMs - commandMs })}\n`,
      )
      return { hits, passed: results.filter((result) => result.passed).length }
    },
  )
}

test.each([SMALL_CHECKOUT, LARGE_CHECKOUT])(
  "measure cold and warm task gate sweeps on %i tracked files",
  async (tracked) => {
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
    expect(declared).toEqual(expected)
    expect(checkout).toEqual(expected)
  },
  TIMEOUT_MS,
)
