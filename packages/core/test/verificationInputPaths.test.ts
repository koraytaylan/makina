import { expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { scratchDirectories } from "./execution.ts"
import { fixture, unkeyable, unkeyableSweep } from "./verificationFixtures.ts"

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
