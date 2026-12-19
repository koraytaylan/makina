import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { shellQuote } from "../src/execution.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { withProgramStub } from "./programStub.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

const PROOF_TOOL = "makina-test-gate-tool"

test.each(["checkout", "declared", "setup"])(
  "a checked %s proof reruns when the executable changes in place on an unchanged PATH",
  async (scope) => {
    const root = await checkout()
    const tool = { name: "tool", command: PROOF_TOOL }
    const gate: Gate = { ...tool }
    if (scope === "declared") {
      gate.inputs = ["input"]
    }
    if (scope === "setup") {
      gate.command = "cat input"
      gate.setup = [tool]
    }
    await withProgramStub(PROOF_TOOL, "echo v1; exit 0", async (file) => {
      const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
      expect((await run())[0]?.output).toContain("v1")
      expect((await run())[0]?.reused).toBe(true)
      await writeFile(file, "#!/bin/sh\necho v2; exit 1\n")
      const [failed] = await run()
      expect(failed?.passed).toBe(false)
      expect(failed?.output).toContain("v2")
      expect(failed?.reused).toBeUndefined()
    })
  },
)

test("a checked sweep rejects an earlier cached gate if a later command removes its program", async () => {
  const root = await checkout()
  const tool = { name: "tool", command: PROOF_TOOL }
  const checked = { rejectCheckoutChanges: true }
  await withProgramStub(PROOF_TOOL, "echo v1", async (file) => {
    expect((await runGates([tool], root, noop, checked))[0]?.passed).toBe(true)
    const change = { name: "change", command: `rm ${shellQuote(file)}` }
    const [result] = await runGates([tool, change], root, noop, checked)
    expect(result).toMatchObject({ passed: false, reused: true, violation: true })
    expect(result?.output).toContain("Verification environment changed during the gate sweep")
    expect((await runGates([tool], root, noop, checked))[0]?.passed).toBe(false)
  })
})

test("setup that replaces its own tool leaves no reusable proof and never starts the gate", async () => {
  const root = await checkout()
  const gate = {
    name: "check",
    command: "mkdir -p out && echo ran > out/ran",
    setup: [{ name: "prepare", command: PROOF_TOOL }],
  }
  const checked = { rejectCheckoutChanges: true }
  await withProgramStub(PROOF_TOOL, 'chmod -x "$0"', async () => {
    const [result] = await runGates([gate], root, noop, checked)
    expect(result).toMatchObject({ passed: false, preparation: true, violation: true })
    expect(result?.output).toContain("Preparation 'prepare' changed the verification environment")
    expect((await runGates([gate], root, noop, checked))[0]?.passed).toBe(false)
    await expect(readFile(join(root, "out", "ran"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})
