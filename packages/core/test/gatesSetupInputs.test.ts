import { afterEach, expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import type { Gate } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

async function configuredCheckout() {
  const root = await checkout()
  const config = join(root, "out", "config")
  await mkdir(join(root, "out"))
  await writeFile(config, "ready\n")
  const setup = { name: "configure", command: "grep ready out/config", inputs: ["out/config"] }
  const gate: Gate = { name: "read", command: "cat input", setup: [setup] }
  return { root, config, setup, gate }
}

test.each(["declared", "whole"])(
  "a %s gate reuses a pass only while its setup's ignored input still matches",
  async (scope) => {
    const { root, config, gate } = await configuredCheckout()
    if (scope === "declared") {
      gate.inputs = ["input"]
    }
    const run = async (bypassCache = false) =>
      (await runGates([gate], root, noop, { rejectCheckoutChanges: true, bypassCache }))[0]
    expect((await run())?.passed).toBe(true)
    expect(await run()).toMatchObject({ passed: true, reused: true })
    await writeFile(config, "broken\n")
    const failure = {
      passed: false,
      preparation: true,
      output: expect.stringContaining("grep ready"),
    }
    expect(await run(true)).toMatchObject(failure)
    expect(await run()).toMatchObject(failure)
    await writeFile(config, "ready\n")
    await writeFile(join(root, "unrelated"), "changed")
    const proof = await run()
    expect(proof?.passed).toBe(true)
    expect(Boolean(proof?.reused)).toBe(scope === "declared")
  },
)

test("a later command invalidates a cached pass and shared preparation on a changed setup input", async () => {
  const { root, gate } = await configuredCheckout()
  const options = { rejectCheckoutChanges: true }
  const prepared = { ...gate, name: "prepare", inputs: ["input"] }
  const write = { name: "change", command: "echo broken > out/config" }
  const last = { ...gate, name: "last", command: "touch out/last" }
  expect((await runGates([gate], root, noop, options))[0]?.passed).toBe(true)
  const [cached, first, changed, refused] = await runGates(
    [gate, prepared, write, last],
    root,
    noop,
    options,
  )
  expect(cached?.reused).toBe(true)
  for (const result of [cached, first]) {
    expect(result).toMatchObject({
      passed: false,
      violation: true,
      output: expect.stringContaining("Declared verification inputs changed during the gate sweep"),
    })
  }
  expect(changed?.passed).toBe(true)
  expect(refused).toMatchObject({
    passed: false,
    preparation: true,
    output: expect.stringContaining("grep ready"),
  })
  expect(await Bun.file(join(root, "out", "last")).exists()).toBe(false)
})

test("a gate changing its own setup input fails before the sweep accepts it", async () => {
  const { root, gate } = await configuredCheckout()
  gate.command = "echo broken > out/config"
  const [result] = await runGates([gate], root, noop, {
    rejectCheckoutChanges: true,
    bypassCache: true,
  })
  expect(result).toMatchObject({
    passed: false,
    violation: true,
    output: expect.stringContaining("Declared verification inputs changed during execution"),
  })
})

test.each([
  ["symlink", "out/link"],
  ["mutation", "changed"],
  ["replacement", "out/config"],
])("a setup input %s prevents the gate from running", async (kind, detail) => {
  const { root, gate, setup } = await configuredCheckout()
  gate.command = "touch out/ran"
  if (kind === "symlink") {
    await symlink("config", join(root, "out", "link"))
    setup.inputs = ["out/link"]
    setup.command = "touch out/prepared"
  } else if (kind === "replacement") {
    setup.command = "rm out/config && ln -s ../input out/config"
  } else {
    setup.command = "echo broken > out/config"
  }
  const [result] = await runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect(result).toMatchObject({ passed: false, preparation: true, violation: true })
  expect(result?.output).toContain("Preparation 'configure'")
  expect(result?.output).toContain(detail)
  expect(await Bun.file(join(root, "out", "prepared")).exists()).toBe(false)
  expect(await Bun.file(join(root, "out", "ran")).exists()).toBe(false)
})

test("a second setup cannot change an input of the first before the parent gate runs", async () => {
  const { root, gate, setup } = await configuredCheckout()
  gate.setup = [setup, { name: "rewrite", command: "echo broken > out/config" }]
  gate.command = "touch out/ran"
  const [result] = await runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect(result).toMatchObject({
    passed: false,
    preparation: true,
    violation: true,
    output: expect.stringContaining("Preparation 'rewrite' changed declared inputs"),
  })
  expect(await Bun.file(join(root, "out", "ran")).exists()).toBe(false)
})
