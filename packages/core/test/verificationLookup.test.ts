import { expect, mock, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runGatesApplyingFixes } from "../src/gateFix.ts"
import { runGates } from "../src/gates.ts"
import { prove } from "../src/lifecycleProof.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { verifiedGate } from "../src/verifiedGate.ts"
import { scratchDirectories } from "./execution.ts"
import { checkoutFixture, fixture } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-lookup-")

test("an unreadable declared input cancels sibling hashes and keeps the gate from running", async () => {
  const { root, gate } = await fixture(scratch)
  await writeFile(join(root, "config"), "settings")
  const hashes = spyOn(
    await import("../src/snapshotEntries.ts"),
    "hashRegularFile",
  ).mockRejectedValueOnce(new Error("config unreadable"))
  try {
    const result = await verifiedGate(gate, root, () => Promise.reject(new Error("gate ran")))
    expect(result.passed).toBe(false)
    expect(result.output).toContain("config unreadable")
    expect(await readFile(join(root, "input"), "utf8")).toBe("original")
    expect(hashes.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  } finally {
    hashes.mockRestore()
  }
})

const COLD_SWEEPS = [
  [false, []],
  [true, ["acceptance"]],
] as const

test.each(COLD_SWEEPS)(
  "two setup commands share checked boundaries and keep fresh post-command reads (declared: %j)",
  async (declared, acceptance) => {
    const { root } = await checkoutFixture(scratch)
    const checkout = await import("../src/checkoutSnapshot.ts")
    const reads = spyOn(checkout, "checkoutSnapshot")
    const gate = {
      name: "verify",
      command: "cat input",
      ...(declared && { inputs: ["input"] }),
      setup: [
        { name: "first", command: "test -s input" },
        { name: "second", command: "grep -q original input" },
      ],
    }
    try {
      const { results } = await runGatesApplyingFixes([gate], root, noop, {
        rejectCheckoutChanges: true,
        readOnlyObservers: true,
        beforePass: () => checkout.checkoutSnapshot(root, undefined, "task baseline"),
      })
      expect(results).toMatchObject([{ passed: true }])
      const stages = reads.mock.calls.map((call) => call[2])
      expect(stages).toEqual(["task baseline", "setup", "setup", "proof", ...acceptance])
    } finally {
      reads.mockRestore()
    }
  },
)

test.each(COLD_SWEEPS)(
  "a task sweep uses the last command's scan unless it rechecks declared inputs or ends with a cache hit (declared inputs: %j)",
  async (declared, acceptance) => {
    const { root } = await checkoutFixture(scratch)
    const gates = ["one", "two", "three", "four", "five"].map((name) => ({
      name,
      command: `echo ${name} && cat input`,
      ...(declared && { inputs: ["input"] }),
    }))
    const checkout = await import("../src/checkoutSnapshot.ts")
    const sweep = () =>
      runGatesApplyingFixes(gates, root, noop, {
        rejectCheckoutChanges: true,
        readOnlyObservers: true,
        beforePass: () => checkout.checkoutSnapshot(root, undefined, "task baseline"),
      })
    const reads = spyOn(checkout, "checkoutSnapshot")
    const stages = () => reads.mock.calls.map((call) => call[2])
    try {
      expect((await sweep()).results).toMatchObject(gates.map(() => ({ passed: true })))
      expect(stages()).toEqual(["task baseline", ...gates.map(() => "proof"), ...acceptance])
      reads.mockClear()
      const { results } = await sweep()
      expect(results).toMatchObject(gates.map(() => ({ reused: true, passed: true })))
      expect(stages()).toEqual(["task baseline", "acceptance"])
      gates[0].command = "test -s input"
      reads.mockClear()
      const mixed = (await sweep()).results
      expect(mixed[0]?.reused).toBeUndefined()
      expect(mixed.at(-1)).toMatchObject({ passed: true, reused: true })
      expect(stages()).toEqual(["task baseline", "proof", "acceptance"])
    } finally {
      reads.mockRestore()
    }
  },
)

test("a result observer editing the checkout invalidates even a single freshly executed gate", async () => {
  const { root } = await checkoutFixture(scratch)
  const input = join(root, "input")
  const onFinalSnapshot = mock(noop)
  const [result] = await runGates([{ name: "verify", command: "cat input" }], root, noop, {
    rejectCheckoutChanges: true,
    onResult: (_gate, observed) => {
      if (observed.passed) {
        writeFileSync(input, "edit")
      }
    },
    onFinalSnapshot,
  })
  expect(result).toMatchObject({ passed: false, violation: true })
  expect(result?.output).toContain("checkout changed during the gate sweep")
  expect(onFinalSnapshot).toHaveBeenCalledWith(undefined)
  expect(await readFile(input, "utf8")).toBe("edit")
})

test("a stop after the last command's scan prevents the sweep reporting acceptance", async () => {
  const { root } = await checkoutFixture(scratch)
  const stop = new AbortController()
  const reason = new Error("stop before acceptance")
  const onFinalSnapshot = mock(noop)
  await expect(
    runGates([{ name: "last", command: "test -s input" }], root, noop, {
      rejectCheckoutChanges: true,
      readOnlyObservers: true,
      signal: stop.signal,
      onResult: () => stop.abort(reason),
      onFinalSnapshot,
    }),
  ).rejects.toBe(reason)
  expect(onFinalSnapshot).not.toHaveBeenCalled()
  expect(await readFile(join(root, "input"), "utf8")).toBe("original")
})

test("an edit during declared input revalidation invalidates a fresh last command's checkout", async () => {
  const { root } = await checkoutFixture(scratch)
  const gates = [
    { name: "first", command: "cat input", inputs: ["input"] },
    { name: "last", command: "test -s input" },
  ]
  const inputs = await import("../src/proofInputs.ts")
  const read = inputs.hashedInputs
  let finished = false
  const other = join(root, "other")
  const hashes = spyOn(inputs, "hashedInputs").mockImplementation(async (...args) => {
    if (finished) {
      await writeFile(other, "late edit")
    }
    return read(...args)
  })
  try {
    const results = await runGates(gates, root, noop, {
      rejectCheckoutChanges: true,
      readOnlyObservers: true,
      onResult: (gate) => {
        finished = gate.name === "last"
      },
    })
    expect(results).toMatchObject([{ passed: true }, { passed: false, violation: true }])
    expect(results[1]?.output).toContain("checkout changed during the gate sweep")
    expect(await readFile(other, "utf8")).toBe("late edit")
  } finally {
    hashes.mockRestore()
  }
})

test.each([{}, { readOnlyObservers: true, onProgress: noop, onResult: noop }])(
  "a warm checked sweep hashes identical and overlapping inputs once for lookup and once again for acceptance with observers %j",
  async (observers) => {
    const { root } = await checkoutFixture(scratch)
    const gates = ["first", "second", "third"].map((name) => ({
      name,
      command: `echo ${name} && cat input`,
      inputs: ["input"],
    }))
    gates.push({ name: "glob", command: "echo glob && cat input", inputs: ["inp*"] })
    const checked = { rejectCheckoutChanges: true }
    await runGates(gates, root, noop, checked)
    const hashes = spyOn(await import("../src/snapshotEntries.ts"), "hashRegularFile")
    try {
      const results = await runGates(gates, root, noop, { ...checked, ...observers })
      expect(results).toHaveLength(gates.length)
      for (const [index, result] of results.entries()) {
        expect(result).toMatchObject({ passed: true, reused: true })
        expect(result.output).toContain(`${gates[index]?.name}\noriginal`)
      }
      expect(hashes).toHaveBeenCalledTimes(2)
    } finally {
      hashes.mockRestore()
    }
  },
)

test.each(["command", "setup", "callback"])(
  "a %s changing an ignored input after a cache hit forces a fresh lookup",
  async (writer) => {
    const { root } = await checkoutFixture(scratch)
    await writeFile(join(root, ".gitignore"), "dep\n")
    await writeFile(join(root, "dep"), "original")
    const first = { name: "first", command: "cat dep", inputs: ["dep"] }
    const last = { name: "last", command: "cat dep", inputs: ["dep"] }
    const checked = { rejectCheckoutChanges: true }
    await runGates([first, last], root, noop, checked)
    const change = { name: "write", command: "echo changed > dep" }
    const gates: Gate[] = [first]
    if (writer === "setup") {
      gates.push({ name: "prepare", command: "cat dep", inputs: ["dep"], setup: [change] })
    } else if (writer === "command") {
      gates.push({ ...change, inputs: ["input"] })
    }
    gates.push(last)
    const results = await runGates(gates, root, noop, {
      ...checked,
      ...(writer !== "callback" && { readOnlyObservers: true }),
      onProgress: async ({ gate, kind }) => {
        if (writer === "callback" && gate === last && kind === "start") {
          await writeFile(join(root, "dep"), "changed")
        }
      },
    })
    expect(results[0]).toMatchObject({ passed: false, violation: true })
    expect(results[0]?.output).toContain(
      "Declared verification inputs changed during the gate sweep",
    )
    expect(results.at(-1)).toMatchObject({
      passed: true,
      output: expect.stringContaining("changed"),
    })
    expect(results.at(-1)?.reused).toBeUndefined()
  },
)

test.each([false, true])(
  "a fresh checked lifecycle sweep shares the baseline while rerunning every gate (declared inputs: %j)",
  async (declared) => {
    const { root } = await checkoutFixture(scratch)
    await writeFile(join(root, ".gitignore"), "runs\nsetup-runs\n")
    const names = ["first", "second", "third"]
    const setup = [{ name: "prepare", command: "printf x >> setup-runs" }]
    const gates = names.map((name) => ({
      name,
      command: `grep -q original input && echo ${name} >> runs`,
      ...(declared && { inputs: ["input"] }),
      setup,
    }))
    const checked = { rejectCheckoutChanges: true }
    expect(await runGates(gates, root, noop, checked)).toMatchObject(
      names.map(() => ({ passed: true })),
    )
    const reads = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutSnapshot")
    try {
      const evidence = await prove(gates, root, noop, { ...checked, onProgress: noop })
      expect(evidence).toHaveLength(gates.length)
      expect(await readFile(join(root, "runs"), "utf8")).toBe(
        `${[...names, ...names].join("\n")}\n`,
      )
      expect(await readFile(join(root, "setup-runs"), "utf8")).toBe("xx")
      const setupReads = 2
      const finalRead = Number(declared)
      expect(reads).toHaveBeenCalledTimes(setupReads + finalRead + gates.length)
    } finally {
      reads.mockRestore()
    }
  },
)

test("a fresh checked sweep remeasures the checkout after an observer that can edit it", async () => {
  const { root } = await checkoutFixture(scratch)
  const input = join(root, "input")
  const original = await readFile(input, "utf8")
  const gates = [
    { name: "first", command: "true" },
    { name: "rewrite", command: "printf original > input" },
    { name: "unneeded", command: "true" },
  ]
  const results = await runGates(gates, root, noop, {
    bypassCache: true,
    rejectCheckoutChanges: true,
    onProgress: async ({ gate, kind }) => {
      if (gate.name === "rewrite" && kind === "start") {
        await writeFile(input, "observer edit\n")
      }
    },
  })
  expect(results).toMatchObject([{ passed: true }, { passed: false, violation: true }])
  expect(results[1]?.output).toContain("gate 'rewrite' changed project files or Git state")
  expect(await readFile(input, "utf8")).toBe(original)
})
