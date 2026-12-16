import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { GateRunOptions } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { within } from "./timing.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

async function preparedCheckout() {
  const root = await checkout()
  await mkdir(join(root, "out"))
  await writeFile(join(root, "out", "generated"), "old\n")
  const gate: Gate = {
    name: "generated",
    command: "printf g >> out/gate-runs && cat out/generated",
    inputs: ["out/generated"],
    setup: [
      { name: "generate", command: "printf s >> out/setup-runs && printf 'new\n' > out/generated" },
    ],
  }
  return { root, gate }
}

async function concurrentSweeps(
  { root, gate }: Awaited<ReturnType<typeof preparedCheckout>>,
  options: {
    first?: GateRunOptions
    second?: GateRunOptions
    beforeWait?: Gate[]
    secondGate?: Gate
  } = {},
) {
  const started = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const competing = Promise.withResolvers<void>()
  const first = runGates([gate], root, noop, {
    rejectCheckoutChanges: true,
    ...options.first,
    onProgress: async ({ phase, kind }) => {
      if (phase === "setup" && kind === "start") {
        started.resolve()
        await within(released.promise, "the second sweep to arrive")
      }
    },
  })
  await within(started.promise, "the first sweep to begin setup")
  const second = runGates([...(options.beforeWait ?? []), options.secondGate ?? gate], root, noop, {
    rejectCheckoutChanges: true,
    ...options.second,
    onProgress: (progress) => {
      if (progress.phase === "setup" || progress.kind === "wait") {
        competing.resolve()
      }
      return options.second?.onProgress?.(progress)
    },
  })
  try {
    await within(competing.promise, "the second sweep to reach setup or wait for it")
  } catch (error) {
    released.resolve()
    throw error
  }
  return { first, second, release: released.resolve }
}

test("concurrent checked sweeps prepare and verify equivalent landing and final gates once", async () => {
  const fixture = await preparedCheckout()
  fixture.gate.afterLanding = true
  const { first, second, release } = await concurrentSweeps(fixture, {
    secondGate: { ...fixture.gate, afterLanding: undefined, scope: "integration" },
  })
  release()
  const [original, concurrent] = await within(Promise.all([first, second]), "both checked sweeps")
  const { root } = fixture
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("s")
  expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("g")
  expect(original[0]).toMatchObject({ passed: true, output: expect.stringContaining("new") })
  expect(concurrent[0]).toMatchObject({ passed: true, reused: true })
})

test("a second checked sweep reads declared inputs again after the first proof passes", async () => {
  const fixture = await preparedCheckout()
  const { root, gate } = fixture
  gate.setup = [{ name: "prepare", command: "printf s >> out/setup-runs" }]
  const beforeWait = [{ name: "earlier", command: "cat out/generated", inputs: gate.inputs }]
  await runGates(beforeWait, root, noop, { rejectCheckoutChanges: true })
  const proofFinished = Promise.withResolvers<void>()
  const { first, second, release } = await concurrentSweeps(fixture, {
    beforeWait,
    second: {
      readOnlyObservers: true,
      onProgress: async ({ kind }) => {
        if (kind === "wait") {
          await within(proofFinished.promise, "the first sweep to pass")
        }
      },
    },
  })
  release()
  try {
    expect((await within(first, "the original proof"))[0]?.passed).toBe(true)
    await writeFile(join(root, "out", "generated"), "edited during wait\n")
  } finally {
    proofFinished.resolve()
  }
  const [earlier, result] = await within(second, "the waiting sweep to check the edited input")
  expect(earlier).toMatchObject({ passed: false, violation: true })
  expect(earlier?.output).toContain("Declared verification inputs changed during the gate sweep")
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("ss")
  expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("gg")
  expect(result).toMatchObject({
    passed: true,
    output: expect.stringContaining("edited during wait"),
  })
  expect((await runGates([gate], root, noop, { rejectCheckoutChanges: true }))[0]?.reused).toBe(
    true,
  )
})

test("a live waiter retries setup after the owner is cancelled", async () => {
  const fixture = await preparedCheckout()
  const owner = new AbortController()
  const { first, second, release } = await concurrentSweeps(fixture, {
    first: { signal: owner.signal },
  })
  owner.abort(new Error("cancel the owner"))
  release()
  await expect(first).rejects.toThrow("cancel the owner")
  const [result] = await within(second, "the waiter to retry the cancelled preparation")
  expect(result?.passed).toBe(true)
  expect(await readFile(join(fixture.root, "out", "setup-runs"), "utf8")).toBe("s")
})

test("cancelling a waiting sweep leaves the owner's proof running", async () => {
  const fixture = await preparedCheckout()
  const waiter = new AbortController()
  const { first, second, release } = await concurrentSweeps(fixture, {
    second: { signal: waiter.signal },
  })
  waiter.abort(new Error("cancel the waiter"))
  try {
    await expect(within(second, "the waiting sweep to abort")).rejects.toThrow("cancel the waiter")
  } finally {
    release()
  }
  expect((await within(first, "the owner to finish"))[0]?.passed).toBe(true)
  expect(await readFile(join(fixture.root, "out", "setup-runs"), "utf8")).toBe("s")
})

test("a failed setup releases the reservation and the live waiter prepares again", async () => {
  const fixture = await preparedCheckout()
  const { root, gate } = fixture
  gate.setup = [
    {
      name: "generate",
      command:
        "if [ ! -e out/setup-runs ]; then printf s > out/setup-runs; exit 1; fi; printf s >> out/setup-runs",
    },
  ]
  const { first, second, release } = await concurrentSweeps(fixture)
  release()
  const [original, concurrent] = await within(Promise.all([first, second]), "both checked sweeps")
  expect(original[0]).toMatchObject({
    passed: false,
    preparation: true,
    output: expect.stringContaining("exit 1"),
  })
  expect(concurrent[0]?.passed).toBe(true)
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("ss")
  expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("g")
})

test("an equivalent pending command failure is reported to both sweeps and a later sweep reruns it", async () => {
  const fixture = await preparedCheckout()
  const { root, gate } = fixture
  gate.command = "printf g >> out/gate-runs; exit 1"
  const { first, second, release } = await concurrentSweeps(fixture)
  release()
  const [original, concurrent] = await within(Promise.all([first, second]), "both checked sweeps")
  expect(concurrent[0]).toMatchObject({
    passed: false,
    fingerprint: original[0]?.fingerprint,
    output: expect.stringContaining("exit 1"),
  })
  expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("g")
  expect((await runGates([gate], root, noop, { rejectCheckoutChanges: true }))[0]?.passed).toBe(
    false,
  )
  expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("gg")
})

test("a waiting checked proof inherits the owner's setup violation", async () => {
  const fixture = await preparedCheckout()
  const { root, gate } = fixture
  gate.setup = [
    {
      name: "generate",
      command:
        "if [ ! -e out/setup-runs ]; then printf changed > input; fi; printf s >> out/setup-runs",
    },
  ]
  const { first, second, release } = await concurrentSweeps(fixture)
  release()
  const [original, concurrent] = await within(Promise.all([first, second]), "both checked sweeps")
  expect(original[0]).toMatchObject({ passed: false, preparation: true, violation: true })
  expect(concurrent[0]).toMatchObject({
    passed: false,
    preparation: true,
    violation: true,
    output: expect.stringContaining("changed project files or checkout Git state"),
  })
  expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("s")
  expect(await Bun.file(join(root, "out", "gate-runs")).exists()).toBe(false)
})

test.each([{ bypassCache: true }, { rejectCheckoutChanges: false }])(
  "a sweep with options %j executes independently of checked preparation",
  async (options) => {
    const fixture = await preparedCheckout()
    const { root, gate } = fixture
    gate.inputs = ["input"]
    const { first, second, release } = await concurrentSweeps(fixture, { second: options })
    try {
      expect((await within(second, "the independent sweep"))[0]?.passed).toBe(true)
    } finally {
      release()
    }
    expect((await within(first, "the checked owner"))[0]?.passed).toBe(true)
    expect(await readFile(join(root, "out", "setup-runs"), "utf8")).toBe("ss")
    expect(await readFile(join(root, "out", "gate-runs"), "utf8")).toBe("gg")
  },
)
