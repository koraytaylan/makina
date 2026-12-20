import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { runGates } from "../src/gates.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { proofDigest, sweepInputReader } from "../src/proofDigest.ts"
import { encodedInputs, mergedChunks } from "../src/proofFrames.ts"
import { mapBounded, mapSequentially } from "../src/sequential.ts"
import { SNAPSHOT_FRAME_WINDOW, SNAPSHOT_HASH_CONCURRENCY } from "../src/snapshotEntries.ts"
import { scratchDirectories } from "./execution.ts"
import { checkoutFixture, fixture, unkeyable, unkeyableSweep } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

test.each(["src/.", "src//", "./src/./", "src/.//**", "src/*/."])(
  "a configured %s input invalidates a cached pass after a descendant changes",
  async (input) => {
    const h = await fixture(scratch)
    await mkdir(join(h.root, "src", "nested"), { recursive: true })
    const path = join(h.root, "src", "nested", ".item")
    await writeFile(path, "original")
    const { gates } = parseFactoryConfig(
      `[[gates]]\nname = "check"\ncommand = "grep -q original src/nested/.item"\ninputs = ["${input}"]`,
    )
    const run = () => runGates(gates, h.root, noop)
    expect((await run())[0]?.passed).toBe(true)
    expect((await run())[0]?.reused).toBe(true)
    await writeFile(path, "changed")
    expect((await run())[0]).toMatchObject({ passed: false })
  },
)

test("an absent literal behind a symlink cannot reuse a proof of its absence", async () => {
  const h = await fixture(scratch)
  const other = await fixture(scratch)
  h.gate.inputs = ["nested/optional"]
  expect((await h.run())[0]?.passed).toBe(true)
  expect((await h.run())[0]?.reused).toBe(true)
  await symlink(other.root, join(h.root, "nested"))
  expect(await unkeyableSweep(h, "traverses a symlink")).toEqual(unkeyable("x"))
})

test("an optional glob invalidates its pass when a matching file appears", async () => {
  const h = await fixture(scratch)
  h.gate.inputs = ["optional/*.txt"]
  expect((await h.run())[0]?.passed).toBe(true)
  expect((await h.run())[0]?.reused).toBe(true)
  await mkdir(join(h.root, "optional"))
  await writeFile(join(h.root, "optional", "found.txt"), "new")
  expect((await h.run())[0]?.reused).toBeUndefined()
  expect(await h.count()).toBe("xx")
})

async function sourceCheckout() {
  const { root } = await checkoutFixture(scratch)
  await mkdir(join(root, "src"))
  await writeFile(join(root, ".gitignore"), "src/.dep\n")
  await mapBounded(
    Array.from({ length: SNAPSHOT_HASH_CONCURRENCY }, (_, i) => String(i)),
    SNAPSHOT_HASH_CONCURRENCY,
    (name) => writeFile(join(root, "src", name), "tracked"),
  )
  await commitAll(root, "test: track source")
  await writeFile(join(root, "src/new"), "untracked")
  await writeFile(join(root, "src/.dep"), "ignored")
  return root
}

test("recursive inputs share fresh file reads with each command guard and the acceptance scan", async () => {
  const root = await sourceCheckout()
  const gates = ["first", "last"].map((name) => ({
    name,
    command: `echo ${name} && cat src/0 src/new src/.dep`,
    inputs: ["src/**"],
  }))
  const checkout = await import("../src/checkoutSnapshot.ts")
  const initialSnapshot = await checkout.checkoutSnapshot(root)
  const hashes = spyOn(await import("../src/snapshotEntries.ts"), "hashRegularFile")
  try {
    const results = await runGates(gates, root, noop, {
      rejectCheckoutChanges: true,
      initialSnapshot,
    })
    expect(results).toMatchObject(gates.map(() => ({ passed: true })))
    const paths = hashes.mock.calls.map(([path]) => path)
    for (const file of ["0", "new"]) {
      // Initial lookup, each command's guard, then a single fresh read for acceptance.
      expect(paths.filter((path) => path === join(root, "src", file))).toHaveLength(
        2 + gates.length,
      )
    }
    // Git skips the dependency, so every post-command read must hash it too.
    expect(paths.filter((path) => path === join(root, "src/.dep"))).toHaveLength(2 + gates.length)
  } finally {
    hashes.mockRestore()
  }
})

test("recursive and direct globs share expansion and validate each file once per fresh read", async () => {
  const root = await sourceCheckout()
  await mkdir(join(root, "src/nested"))
  const hidden = join(root, "src/nested/.hidden")
  await writeFile(hidden, "original")
  const reader = sweepInputReader(root)
  const gates = [
    { name: "source", command: "cat src/0", inputs: ["src/**"] },
    { name: "both", command: "cat src/0 input", inputs: ["input", "./src/**"] },
    { name: "direct", command: "cat src/nested/.hidden", inputs: ["src/*"] },
    { name: "subset", command: "cat src/0", inputs: ["src/0*"] },
  ]
  const expected = await mapSequentially(gates, (gate) => proofDigest(gate, root))
  const scans = spyOn(Bun.Glob.prototype, "scan")
  const stats = spyOn(await import("node:fs/promises"), "lstat")
  try {
    const read = async () => {
      expect(await mapSequentially(gates, (gate) => reader.read(gate))).toEqual(expected)
      expect(scans).toHaveBeenCalledTimes(2)
      expect(stats.mock.calls.filter(([path]) => path === join(root, "src/0"))).toHaveLength(1)
    }
    await read()
    reader.clear()
    scans.mockClear()
    stats.mockClear()
    await read()
    await writeFile(hidden, "changed")
    reader.clear()
    expect(await reader.read(gates[0])).not.toBe(expected[0])
  } finally {
    scans.mockRestore()
    stats.mockRestore()
  }
})

test("interleaved and duplicate literals expand the common glob once per read interval", async () => {
  const root = await sourceCheckout()
  const reader = sweepInputReader(root)
  const gates = ["a", "b", "c", "t", "z"].map((literal) => ({
    name: literal,
    command: "cat src/0",
    inputs: ["src/**", "input", "src/0", literal],
  }))
  await mapSequentially(gates, (gate) => writeFile(join(root, gate.name), gate.name))
  const expected = await mapSequentially(gates, (gate) => proofDigest(gate, root))
  const expansions = spyOn(await import("../src/proofInputs.ts"), "hashedInputs")
  try {
    const read = async () => {
      expect(await mapSequentially(gates, (gate) => reader.read(gate))).toEqual(expected)
      expect(
        expansions.mock.calls.filter(([patterns]) => patterns.includes("src/**")),
      ).toHaveLength(1)
    }
    await read()
    reader.clear()
    expansions.mockClear()
    await read()
  } finally {
    expansions.mockRestore()
  }
})

test("mixed frames preserve multibyte paths and deduplicate across a chunk boundary", () => {
  const width = String(SNAPSHOT_FRAME_WINDOW).length
  const entry = (i: number) => ({
    path: `src/é-${String(i).padStart(width, "0")}`,
    mode: 0,
    digest: Buffer.from("file"),
  })
  const common = Array.from({ length: SNAPSHOT_FRAME_WINDOW + 1 }, (_, i) => entry(i))
  const middle = { ...entry(0), path: `${entry(SNAPSHOT_FRAME_WINDOW - 1).path}-extra` }
  const extra = [entry(0), middle, entry(SNAPSHOT_FRAME_WINDOW)]
  const expected = encodedInputs([
    ...common.slice(0, SNAPSHOT_FRAME_WINDOW),
    middle,
    entry(SNAPSHOT_FRAME_WINDOW),
  ])
  const parts = [encodedInputs(common), encodedInputs(extra)]
  for (const order of [parts, parts.toReversed()]) {
    expect(Buffer.concat(mergedChunks(order))).toEqual(Buffer.concat(expected.chunks))
  }
})

test("mixed input ranges retain one-shot digest ordering and deduplication", async () => {
  const root = await sourceCheckout()
  const reader = sweepInputReader(root)
  const inputs = [
    ["src/**", "src/0"],
    ["src/0*", "src"],
    ["src/1*", "src/0", "src/2"],
    ["missing/**", "src/0"],
    ["src/**", "missing"],
  ]
  await mapSequentially(inputs, async (patterns) => {
    const gate = { name: "check", command: "cat src/0", inputs: patterns }
    expect(await reader.read(gate)).toBe(await proofDigest(gate, root))
  })
})

test("five cached recursive checks read tracked, untracked and ignored inputs once per boundary", async () => {
  const root = await sourceCheckout()
  const checkout = await import("../src/checkoutSnapshot.ts")
  const gates = ["a", "b", "c", "d", "e"].map((name) => ({
    name,
    command: `echo ${name} && cat src/0 src/new src/.dep`,
    inputs: ["src/**"],
  }))
  const sweep = () =>
    runGatesApplyingFixes(gates, root, noop, {
      rejectCheckoutChanges: true,
      readOnlyObservers: true,
      beforePass: (onFile) =>
        checkout.checkoutSnapshot(root, undefined, "task baseline", { onFile }),
    })
  await sweep()
  const hashes = spyOn(await import("../src/snapshotEntries.ts"), "hashRegularFile")
  const expansions = spyOn(await import("../src/proofInputs.ts"), "hashedInputs")
  const reads = spyOn(await import("../src/fsBoundedRead.ts"), "readSizedBytes")
  try {
    expect((await sweep()).results).toMatchObject(gates.map(() => ({ passed: true, reused: true })))
    expect(expansions).toHaveBeenCalledTimes(2)
    const buffers = new Set(reads.mock.calls.map((call) => call[3]))
    expect(buffers.has(undefined)).toBe(false)
    expect(buffers.size).toBeLessThan(reads.mock.calls.length)
    for (const file of ["0", "new", ".dep"]) {
      expect(hashes.mock.calls.filter(([path]) => path === join(root, "src", file))).toHaveLength(2)
    }
  } finally {
    reads.mockRestore()
    expansions.mockRestore()
    hashes.mockRestore()
  }
})

test("an in-place rewrite after input revalidation invalidates checkout acceptance", async () => {
  const root = await sourceCheckout()
  const gate = { name: "check", command: "cat src/0", inputs: ["src/**"] }
  const checkout = await import("../src/checkoutSnapshot.ts")
  const snapshot = checkout.checkoutSnapshot
  const checked = { rejectCheckoutChanges: true, initialSnapshot: await snapshot(root) }
  await runGates([gate], root, noop, checked)
  const input = join(root, "src/0")
  const scans = spyOn(checkout, "checkoutSnapshot").mockImplementation(async (...args) => {
    if (args[2] === "acceptance") {
      await writeFile(input, "changed")
    }
    return snapshot(...args)
  })
  try {
    const [result] = await runGates([gate], root, noop, checked)
    expect(result).toMatchObject({ passed: false, violation: true, reused: true })
    expect(result?.output).toContain("checkout changed during the gate sweep")
    expect(await readFile(input, "utf8")).toBe("changed")
  } finally {
    scans.mockRestore()
  }
})

test("a file replaced between the guard scan and input validation fails its gate without caching", async () => {
  const root = await sourceCheckout()
  const gate = { name: "verify", command: "cat src/0", inputs: ["src/**"] }
  const checkout = await import("../src/checkoutSnapshot.ts")
  const snapshot = checkout.checkoutSnapshot
  const initialSnapshot = await snapshot(root)
  const input = join(root, "src/0")
  const replacement = join(root, "replacement")
  const checked = { rejectCheckoutChanges: true, initialSnapshot }
  const scans = spyOn(checkout, "checkoutSnapshot").mockImplementation(async (...args) => {
    const digest = await snapshot(...args)
    if (args[2] === "proof") {
      await writeFile(replacement, "changed")
      await rename(replacement, input)
    }
    return digest
  })
  try {
    const [result] = await runGates([gate], root, noop, checked)
    expect(result).toMatchObject({ passed: false, violation: true })
    expect(result?.output).toContain("Declared verification inputs changed during execution")
    expect(await readFile(input, "utf8")).toBe("changed")
  } finally {
    scans.mockRestore()
  }
  await writeFile(input, "tracked")
  const [retry] = await runGates([gate], root, noop, checked)
  expect(retry?.passed).toBe(true)
  expect(retry?.reused).toBeUndefined()
})

test("glob matches under a linked parent cannot supply evidence", async () => {
  const h = await fixture(scratch)
  const other = await fixture(scratch)
  h.gate.inputs = ["linked/**"]
  await symlink(other.root, join(h.root, "linked"))
  expect(await unkeyableSweep(h, "traverses a symlink")).toEqual(unkeyable(""))
})
