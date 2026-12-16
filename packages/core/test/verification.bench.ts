/** Run explicitly with bun test ./packages/core/test/verification.bench.ts. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { runGates } from "../src/gates.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { mapBounded, mapSequentially } from "../src/sequential.ts"
import type { Gate } from "../src/types.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-proof-benchmark-")
const TRACKED = 2000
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

async function measure(root: string, gates: Gate[], scope: string) {
  return await mapSequentially(
    Array.from({ length: WARM_RUNS + 1 }, (_, i) => i),
    async (iteration) => {
      const started = performance.now()
      const results = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
      const wallMs = Math.round(performance.now() - started)
      const hits = results.filter((result) => result.reused).length
      const commandMs = results
        .filter((result) => !result.reused)
        .reduce((sum, result) => sum + (result.durationMs ?? 0), 0)
      process.stdout.write(`${JSON.stringify({ scope, iteration, hits, wallMs, commandMs })}\n`)
      return { hits, passed: results.filter((result) => result.passed).length }
    },
  )
}

test(
  "measure cold and warm proof sweeps with complete and whole-checkout inputs",
  async () => {
    const root = await scratch()
    await initTestRepository(root)
    await populate(root, "src", TRACKED)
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
    )
    const checkout = await measure(root, gates, "checkout")
    const expected = [
      { hits: 0, passed: CHECKS },
      ...Array.from({ length: WARM_RUNS }, () => ({ hits: CHECKS, passed: CHECKS })),
    ]
    expect(declared).toEqual(expected)
    expect(checkout).toEqual(expected)
  },
  TIMEOUT_MS,
)
