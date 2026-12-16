import { expect, spyOn, test } from "bun:test"
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { prove } from "../src/lifecycleProof.ts"
import { noop } from "../src/noop.ts"
import { verifiedGate } from "../src/verifiedGate.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import {
  checkoutFixture,
  execution,
  fixture,
  SHA256_HEX_PATTERN,
  UNKEYABLE_INPUTS,
  unkeyable,
  unkeyableSweep,
} from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

test("a fresh checked proof rejects a symlink prepared as an input before the gate runs", async () => {
  const { root } = await checkoutFixture(scratch)
  await writeFile(join(root, ".gitignore"), "dep\nruns\n")
  const gate = {
    name: "baseline",
    inputs: ["dep"],
    setup: [{ name: "prepare", command: "ln -s input dep" }],
    command: "touch runs",
  }
  await expect(prove([gate], root, noop, { rejectCheckoutChanges: true })).rejects.toThrow(
    `${UNKEYABLE_INPUTS} 'dep' is a symlink`,
  )
  expect(await Bun.file(join(root, "runs")).exists()).toBe(false)
})

test("a fresh checked proof stops when a gate changes its own ignored input", async () => {
  const { root } = await checkoutFixture(scratch)
  await writeFile(join(root, ".gitignore"), "dep\nruns\n")
  const gates = [
    {
      name: "baseline",
      inputs: ["dep"],
      setup: [{ name: "prepare", command: "cp input dep" }],
      command: "echo changed > dep",
    },
    { name: "later", command: "touch runs" },
  ]
  await expect(prove(gates, root, noop, { rejectCheckoutChanges: true })).rejects.toThrow(
    "Declared verification inputs changed during execution",
  )
  expect(await Bun.file(join(root, "runs")).exists()).toBe(false)
})

test("a fresh checked proof fails the earlier gate when a later gate changes its ignored input", async () => {
  const { root } = await checkoutFixture(scratch)
  await writeFile(join(root, ".gitignore"), "dep\n")
  await writeFile(join(root, "dep"), "original")
  const before = await checkoutSnapshot(root)
  const gates = [
    { name: "first", command: "grep -q original dep", inputs: ["dep"] },
    { name: "second", command: "echo changed > dep" },
  ]
  await expect(prove(gates, root, noop, { rejectCheckoutChanges: true })).rejects.toThrow(
    "Declared verification inputs changed during the gate sweep. Run 'first' again",
  )
  expect(await checkoutSnapshot(root)).toBe(before)
})

test("fresh checked proofs neither read nor store host proofs and witness actions remain writable", async () => {
  const { root } = await checkoutFixture(scratch)
  const gate = { name: "baseline", command: "cat input", inputs: ["input"] }
  const cache = await import("../src/proofCache.ts")
  const lookup = spyOn(cache, "cachedProof")
  const store = spyOn(cache, "storeProof")
  try {
    await prove([gate], root, noop, { rejectCheckoutChanges: true })
    await prove([{ ...gate, command: "echo changed > input" }], root, noop)
    expect(await readFile(join(root, "input"), "utf8")).toBe("changed\n")
    expect(lookup).not.toHaveBeenCalled()
    expect(store).not.toHaveBeenCalled()
  } finally {
    lookup.mockRestore()
    store.mockRestore()
  }
})

test("symlink inputs cannot hide dependencies outside the declared closure", async () => {
  const h = await fixture(scratch)
  await symlink(join(h.root, "input"), join(h.root, "config"))
  expect(await unkeyableSweep(h)).toEqual(unkeyable(""))
  // The failure was neither cached nor left pending: removing the link proves it afresh.
  await rm(join(h.root, "config"))
  expect((await h.run())[0]?.passed).toBe(true)
  expect(await h.count()).toBe("x")
})

test("an unkeyable declared input fails the sweep's gate after setup instead of rejecting", async () => {
  const h = await fixture(scratch)
  await initTestRepository(h.root)
  await gitOk(h.root, ["add", "input"])
  await gitOk(h.root, ["commit", "-q", "-m", "test: track unkeyable fixture"])
  await mkdir(join(h.root, ".git", "info"), { recursive: true })
  await writeFile(join(h.root, ".git", "info", "exclude"), "config\nsetups\nruns\n")
  await symlink(join(h.root, "input"), join(h.root, "config"))
  h.gate.setup = [{ name: "prepare", command: "printf s >> setups" }]
  expect(await unkeyableSweep(h)).toEqual(unkeyable(""))
  expect(await readFile(join(h.root, "setups"), "utf8")).toBe("s")
})

test("unkeyable inputs fail a direct proof without executing it", async () => {
  const h = await fixture(scratch)
  await symlink(join(h.root, "input"), join(h.root, "config"))
  let executed = false
  const result = await verifiedGate(h.gate, h.root, () => {
    executed = true
    return Promise.resolve(execution({ passed: true, output: "ran" }))
  })
  expect(executed).toBe(false)
  expect(result.passed).toBe(false)
  expect(result.output).toStartWith(UNKEYABLE_INPUTS)
})

test("input closure matching includes hidden files and rejects symlink parents", async () => {
  const h = await fixture(scratch)
  const other = await fixture(scratch)
  await mkdir(join(h.root, "deps"))
  await writeFile(join(h.root, "deps", ".hidden"), "dependency")
  h.gate.inputs = ["input", "deps/**"]
  await h.run()
  await writeFile(join(h.root, "deps", ".hidden"), "changed dependency")
  await h.run()
  expect(await h.count()).toBe("xx")
  await symlink(other.root, join(h.root, "linked"))
  h.gate.inputs = ["linked/input"]
  expect(await unkeyableSweep(h, "traverses a symlink")).toEqual(unkeyable("xx"))
})

test("a declared input turned into a symlink during execution fails that proof instead of the sweep", async () => {
  const h = await fixture(scratch)
  h.gate.inputs = ["input"]
  const result = await verifiedGate(h.gate, h.root, async () => {
    await writeFile(join(h.root, "target"), "original")
    await rm(join(h.root, "input"))
    await symlink("target", join(h.root, "input"))
    return execution({ passed: true, output: "gate evidence" })
  })
  expect(result.passed).toBe(false)
  expect(result.output).toStartWith("gate evidence\n")
  expect(result.output).toContain(
    "Declared verification inputs changed during execution: verification input 'input' is a symlink",
  )
  expect(result.fingerprint).toMatch(SHA256_HEX_PATTERN)
  // The failed proof was never cached: restoring the original input proves it afresh.
  await rm(join(h.root, "input"))
  await writeFile(join(h.root, "input"), "original")
  let executed = false
  const fresh = await verifiedGate(h.gate, h.root, () => {
    executed = true
    return Promise.resolve(execution({ passed: true, output: "fresh proof" }))
  })
  expect(executed).toBe(true)
  expect(fresh).toMatchObject({ passed: true, output: "fresh proof" })
  expect(fresh.reused).toBeUndefined()
})

test("a declared directory input covers edits, additions and deletions beneath it", async () => {
  const h = await fixture(scratch)
  await mkdir(join(h.root, "dir", "nested"), { recursive: true })
  await writeFile(join(h.root, "dir", "nested", "file"), "original")
  h.gate.inputs = ["dir"]
  await h.run()
  await h.run()
  expect(await h.count()).toBe("x")
  await writeFile(join(h.root, "dir", "nested", "file"), "edited")
  await h.run()
  expect(await h.count()).toBe("xx")
  await writeFile(join(h.root, "dir", "added"), "new")
  await h.run()
  expect(await h.count()).toBe("xxx")
  await rm(join(h.root, "dir", "added"))
  // Deletion restores the already proven edited state, so its proof is reused.
  expect((await h.run())[0]?.reused).toBe(true)
  await rm(join(h.root, "dir", "nested", "file"))
  await h.run()
  expect(await h.count()).toBe("xxxx")
  await symlink(join(h.root, "input"), join(h.root, "dir", "linked"))
  expect(await unkeyableSweep(h)).toEqual(unkeyable("xxxx"))
})

test("an input swapped while its proof key is computed is named by its declared path", async () => {
  const h = await fixture(scratch)
  const snapshotEntries = await import("../src/snapshotEntries.ts")
  const swapped = spyOn(snapshotEntries, "hashRegularFile").mockImplementation(async (path) => {
    throw new snapshotEntries.RegularFileMismatchError(path, await lstat(path))
  })
  try {
    const failure = await verifiedGate(h.gate, h.root, () =>
      Promise.reject(new Error("must not execute")),
    )
    expect(failure.passed).toBe(false)
    expect(failure.output).toContain(
      "verification input 'input' changed while its proof key was computed",
    )
    expect(failure.output).not.toContain(h.root)
  } finally {
    swapped.mockRestore()
  }
})

test("a cached declared input changed between cached checks invalidates its own gate", async () => {
  const { root } = await checkoutFixture(scratch)
  const gates = [
    { name: "first", command: "grep -q original input", inputs: ["input"] },
    { name: "second", command: "test ! -f config", inputs: ["config"] },
  ]
  const checked = { rejectCheckoutChanges: true }
  expect((await runGates(gates, root, noop, checked)).every((result) => result.passed)).toBe(true)
  const results = await runGates(gates, root, noop, {
    ...checked,
    onProgress: async ({ gate, kind }) => {
      if (gate.name === "second" && kind === "start") {
        await writeFile(join(root, "input"), "changed")
      }
    },
  })
  expect(results[1]?.reused).toBe(true)
  expect(results[0]).toMatchObject({ passed: false, violation: true })
  expect(results[0]?.output).toContain("Declared verification inputs changed during the gate sweep")
  expect((await runGates(gates, root, noop, checked))[0]?.passed).toBe(false)
})

test.each(["echo changed > dep", "rm dep && ln -s input dep"])(
  "a later gate changing an earlier ignored input with %s invalidates the sweep",
  async (command) => {
    const { root } = await checkoutFixture(scratch)
    await writeFile(join(root, ".gitignore"), "dep\n")
    await writeFile(join(root, "dep"), "original")
    const gates = [
      { name: "first", command: "grep -q original dep", inputs: ["dep"] },
      { name: "second", command },
    ]
    const reported: string[] = []
    let finalSnapshot: string | undefined = "unreported"
    const results = await runGates(gates, root, noop, {
      rejectCheckoutChanges: true,
      initialSnapshot: await checkoutSnapshot(root),
      onResult: (gate, result) => {
        if (!result.passed) {
          reported.push(gate.name)
        }
      },
      onFinalSnapshot: (snapshot) => {
        finalSnapshot = snapshot
      },
    })
    expect(results[1]?.passed).toBe(true)
    expect(results[0]).toMatchObject({ passed: false, violation: true })
    expect(results[0]?.output).toContain(
      "Declared verification inputs changed during the gate sweep",
    )
    expect(finalSnapshot).toBeUndefined()
    expect(reported).toEqual(["first"])
  },
)

test.each([false, true])(
  "declared gates share a supplied baseline with bypassCache %j",
  async (bypassCache) => {
    const { root } = await checkoutFixture(scratch)
    const gates = ["first", "second", "third"].map((name) => ({
      name,
      command: "grep -q original input",
      inputs: ["input"],
    }))
    const initialSnapshot = await checkoutSnapshot(root)
    const reads = spyOn(await import("../src/checkoutSnapshot.ts"), "checkoutSnapshot")
    try {
      const results = await runGates(gates, root, noop, {
        rejectCheckoutChanges: true,
        initialSnapshot,
        bypassCache,
      })
      expect(results.every((result) => result.passed && !result.reused)).toBe(true)
      expect(reads).toHaveBeenCalledTimes(gates.length + 1)
    } finally {
      reads.mockRestore()
    }
  },
)
