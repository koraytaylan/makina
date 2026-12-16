import { expect, spyOn, test } from "bun:test"
import { fstatSync, writeSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cardGateRows } from "../src/cardGateAgents.ts"
import type { GateResult } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { gitOk } from "../src/git.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { noop } from "../src/noop.ts"
import { proofRead } from "../src/proofDigest.ts"
import { verifiedGate } from "../src/verifiedGate.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"
import {
  checkoutFixture,
  execution,
  fixture,
  gitFixture,
  SHORT_PROOF_TIMEOUT_MS,
} from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

test("cancelling a proof while reading a clean tracked file closes the snapshot descriptor", async () => {
  const { gate, root } = await checkoutFixture(scratch)
  const files = await import("../src/fsBoundedRead.ts")
  const read = files.readSizedBytes
  const controller = new AbortController()
  const reason = new Error("stop reading tracked files")
  const scanning = spyOn(files, "readSizedBytes").mockImplementation((...args) => {
    controller.abort(reason)
    return read(...args)
  })
  try {
    await expect(proofRead(gate, root, controller.signal)).rejects.toBe(reason)
    const descriptor = scanning.mock.calls[0]?.[0]
    expect(descriptor).toBeNumber()
    expect(() => fstatSync(descriptor as number)).toThrow()
    expect(await statusClean(root)).toBe(true)
  } finally {
    scanning.mockRestore()
  }
})

test.each([
  ["status", "status", ""],
  ["the index", "--stage", ""],
  ["an untracked status record", "status", "? "],
])(
  "a snapshot refuses invalid UTF-8 from %s without running the gate",
  async (_case, listing, prefix) => {
    const { root } = await checkoutFixture(scratch)
    const marker = join(root, "marker")
    await writeFile(join(root, "untracked"), "original")
    const gitProcess = await import("../src/gitProcess.ts")
    const run = gitProcess.runGit
    const malformed = spyOn(gitProcess, "runGit").mockImplementation(async (launch) => {
      const code = await run(launch)
      if (launch.args.includes(listing)) {
        const invalid = 0xff
        writeSync(launch.stdout, Buffer.concat([Buffer.from(prefix), Buffer.from([invalid, 0])]))
      }
      return code
    })
    try {
      const gate = { name: "bytes", command: "touch marker" }
      await expect(runGates([gate], root, noop, { rejectCheckoutChanges: true })).rejects.toThrow(
        "invalid UTF-8",
      )
      expect(await Bun.file(marker).exists()).toBe(false)
    } finally {
      malformed.mockRestore()
    }
  },
)

test("an unchecked proof never satisfies a checked sweep of the same inputs", async () => {
  const { root, gate } = await gitFixture(scratch)
  const [loose] = await runGates([gate], root, noop)
  expect(loose).toMatchObject({ passed: true })
  expect((await runGates([gate], root, noop))[0]?.reused).toBe(true)
  const [strict] = await runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect(strict?.reused).toBeUndefined()
  expect(strict?.passed).toBe(false)
  expect(strict?.output).toContain("gate 'rewrite' changed project files or Git state")
})

test.each([
  ["passes with unchanged bytes", "cat 'new/file with spaces'", true, "before"],
  [
    "refuses changed bytes",
    "printf 'edited\\n' > 'new/file with spaces'",
    false,
    "gate 'check' changed project files or Git state",
  ],
] as const)(
  "one status call per checked snapshot includes untracked paths and %s",
  async (_case, command, passed, output) => {
    const { root } = await checkoutFixture(scratch)
    await mkdir(join(root, "new"))
    await writeFile(join(root, "new", "file with spaces"), "before\n")
    const git = spyOn(await import("../src/gitProcess.ts"), "runGit")
    try {
      const [result] = await runGates([{ name: "check", command }], root, noop, {
        rejectCheckoutChanges: true,
      })
      expect(result?.passed).toBe(passed)
      expect(result?.output).toContain(output)
      const calls = git.mock.calls.map(([launch]) => launch.args)
      // The proof key and guard share their exact reads before and after the command.
      expect(calls.filter((args) => args.includes("--porcelain=v2"))).toHaveLength(2)
      expect(calls.filter((args) => args.includes("--others"))).toHaveLength(0)
    } finally {
      git.mockRestore()
    }
  },
)

test("a checked proof satisfies later checked and unchecked requests", async () => {
  const h = await fixture(scratch)
  const checked = { checked: true }
  const first = await verifiedGate(
    h.gate,
    h.root,
    () => Promise.resolve(execution({ passed: true, output: "strict" })),
    checked,
  )
  expect(first.reused).toBeUndefined()
  const fail = () => Promise.reject(new Error("must reuse the checked proof"))
  expect((await verifiedGate(h.gate, h.root, fail, checked)).reused).toBe(true)
  expect((await verifiedGate(h.gate, h.root, fail)).reused).toBe(true)
})

test("a checked caller waits for a pending unchecked proof, then proves the gate itself", async () => {
  const h = await fixture(scratch)
  let complete: (result: { passed: boolean; output: string }) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const order: string[] = []
  const loose = verifiedGate(h.gate, h.root, () => {
    started()
    return new Promise((resolve) => {
      complete = (result) => resolve(execution(result))
    })
  })
  await within(active, "the first proof to start")
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      order.push("strict")
      return Promise.resolve(execution({ passed: true, output: "strict proof" }))
    },
    { checked: true },
  )
  await Bun.sleep(SHORT_PROOF_TIMEOUT_MS)
  expect(order).toEqual([])
  order.push("loose settled")
  complete({ passed: true, output: "loose proof" })
  expect((await loose).output).toBe("loose proof")
  expect(await strict).toMatchObject({ passed: true, output: "strict proof" })
  expect(order).toEqual(["loose settled", "strict"])
})

test("an unchecked caller never adopts a pending checked proof's failure, and proves the gate itself", async () => {
  const h = await fixture(scratch)
  let complete: (result: GateResult) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const order: string[] = []
  const strictOutput = "gate 'rewrite' changed project files or Git state"
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        complete = (result) => resolve(execution(result))
      })
    },
    { checked: true },
  )
  await within(active, "the first proof to start")
  const loose = verifiedGate(h.gate, h.root, () => {
    order.push("loose")
    return Promise.resolve(execution({ passed: true, output: "loose proof", fingerprint: "loose" }))
  })
  await Bun.sleep(SHORT_PROOF_TIMEOUT_MS)
  expect(order).toEqual([])
  order.push("strict settled")
  complete({ passed: false, output: strictOutput, fingerprint: "strict" })
  expect(await strict).toMatchObject({ passed: false, output: strictOutput, fingerprint: "strict" })
  const own = await loose
  expect(own).toMatchObject({ passed: true, output: "loose proof", fingerprint: "loose" })
  expect(own.reused).toBeUndefined()
  expect(order).toEqual(["strict settled", "loose"])
})

test("an unchecked caller reuses a pending checked proof once it passes", async () => {
  const h = await fixture(scratch)
  let complete: (result: GateResult) => void = () => undefined
  let started: () => void = () => undefined
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const strict = verifiedGate(
    h.gate,
    h.root,
    () => {
      started()
      return new Promise((resolve) => {
        complete = (result) => resolve(execution(result))
      })
    },
    { checked: true },
  )
  await within(active, "the first proof to start")
  const loose = verifiedGate(h.gate, h.root, () =>
    Promise.reject(new Error("must reuse the checked proof")),
  )
  complete({ passed: true, output: "strict proof" })
  expect((await strict).reused).toBeUndefined()
  expect(await loose).toMatchObject({ passed: true, reused: true })
})

test.each([
  ["clean", "hi\n"],
  ["dirty", "ok\n"],
])(
  "a %s tracked file's raw line endings affect checked proof reuse and the checkout guard",
  async (state, committed) => {
    const { root } = await checkoutFixture(scratch)
    const input = join(root, "input")
    await writeFile(join(root, ".gitattributes"), "input text eol=lf\n")
    await writeFile(input, committed)
    await commitAll(root, "test: normalize tracked line endings")
    const gate = { name: "bytes", command: "test $(wc -c < input) -eq 3" }
    const checked = { rejectCheckoutChanges: true }
    await writeFile(input, "hi\n")
    expect((await runGates([gate], root, noop, checked))[0]?.passed).toBe(true)
    expect((await runGates([gate], root, noop, checked))[0]?.reused).toBe(true)
    await writeFile(input, "hi\r\n")
    if (state === "clean") {
      await gitOk(root, ["add", "input"])
    }
    expect(await statusClean(root)).toBe(state === "clean")
    const [changed] = await runGates([gate], root, noop, checked)
    expect(changed?.reused).toBeUndefined()
    expect(changed?.passed).toBe(false)
    const rewrite = { name: "normalize", command: "printf 'hi\\n' > input" }
    if (state === "clean") {
      rewrite.command += " && git add input"
    }
    const [result] = await runGates([rewrite], root, noop, checked)
    expect(result?.passed).toBe(false)
    expect(result?.output).toContain("changed project files or Git state")
    expect(result?.output.includes("Git lists no changes")).toBe(state === "clean")
    expect((await runGates([gate], root, noop, checked))[0]?.reused).toBe(true)
  },
)

test("a checkout edit between cached checks fails the last gate's row and invalidates the final snapshot", async () => {
  const { root } = await checkoutFixture(scratch)
  const gates = [
    { name: "first", command: "true" },
    { name: "second", command: "grep -q original input" },
  ]
  const checked = { rejectCheckoutChanges: true }
  expect((await runGates(gates, root, noop, checked)).every((result) => result.passed)).toBe(true)
  let finalSnapshot: string | undefined = "unreported"
  const states = new Map<string, string>()
  const rows = cardGateRows(({ id, state }) => states.set(id, state))
  const results = await runGates(gates, root, noop, {
    ...checked,
    onResult: rows?.result,
    onProgress: async (progress) => {
      rows?.progress(progress)
      if (progress.gate.name === "second" && progress.kind === "start") {
        await writeFile(join(root, "input"), "changed")
      }
    },
    onFinalSnapshot: (snapshot) => {
      finalSnapshot = snapshot
    },
  })
  expect(results[0]?.reused).toBe(true)
  expect(results[1]).toMatchObject({ passed: false, violation: true })
  expect(results[1]?.output).toContain("checkout changed during the gate sweep")
  expect(states.get("first")).toBe("done")
  expect(states.get("second")).toBe("failed")
  expect(finalSnapshot).toBeUndefined()
  expect((await runGates(gates, root, noop, checked))[1]?.passed).toBe(false)
})
