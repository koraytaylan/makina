import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { GateResult } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { commitAll } from "../src/gitTree.ts"
import { withJournal } from "../src/journal.ts"
import { noop } from "../src/noop.ts"
import { verifiedGate } from "../src/verifiedGate.ts"
import { scratchDirectories } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import { within } from "./timing.ts"
import {
  checkoutFixture,
  execution,
  fixture,
  gitFixture,
  SHORT_PROOF_TIMEOUT_MS,
} from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-proof-")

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

test("a checked gate keyed on its checkout reads the checkout once before its command and once after", async () => {
  const h = await checkoutFixture(scratch)
  const journal = await testJournal()
  try {
    const [result] = await withJournal(journal, () =>
      runGates([h.gate], h.root, noop, { rejectCheckoutChanges: true }),
    )
    expect(result).toMatchObject({ passed: true })
    const commands = await journalOfType(journal.directory, "git")
    const summaries = commands.filter((entry) => String(entry.args).includes("--porcelain=v2"))
    // The proof key and the guard share each read: the key before the command, the change check after it.
    expect(summaries).toHaveLength(2)
  } finally {
    await h.cleanup()
  }
})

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

test("a dirty tracked file's raw line endings affect checked proof reuse and the checkout guard", async () => {
  const { root } = await checkoutFixture(scratch)
  const input = join(root, "input")
  await writeFile(join(root, ".gitattributes"), "input text eol=lf\n")
  await writeFile(input, "ok\n")
  await commitAll(root, "test: normalize tracked line endings")
  const gate = { name: "bytes", command: "test $(wc -c < input) -eq 3" }
  const checked = { rejectCheckoutChanges: true }
  await writeFile(input, "hi\n")
  expect((await runGates([gate], root, noop, checked))[0]?.passed).toBe(true)
  await writeFile(input, "hi\r\n")
  const [changed] = await runGates([gate], root, noop, checked)
  expect(changed?.reused).toBeUndefined()
  expect(changed?.passed).toBe(false)
  const rewrite = { name: "normalize", command: "printf 'hi\\n' > input" }
  const [result] = await runGates([rewrite], root, noop, checked)
  expect(result?.passed).toBe(false)
  expect(result?.output).toContain("changed project files or Git state")
})
