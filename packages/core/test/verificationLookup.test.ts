import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"
import { checkoutFixture } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-lookup-")

test.each([{}, { readOnlyObservers: true, onProgress: noop, onResult: noop }])(
  "a warm checked sweep hashes identical inputs once for lookup and once again for acceptance with observers %j",
  async (observers) => {
    const { root } = await checkoutFixture(scratch)
    const gates = ["first", "second", "third"].map((name) => ({
      name,
      command: `echo ${name} && cat input`,
      inputs: ["input"],
    }))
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
