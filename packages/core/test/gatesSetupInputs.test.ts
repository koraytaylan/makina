import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { integrationChecks } from "../src/planChecks.ts"
import type { Gate } from "../src/types.ts"
import { reusableProof } from "../src/verifiedGate.ts"
import { removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { taskFixture } from "./planFixture.ts"
import { plan } from "./promptsFixture.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

test("integration gates share adjacent setup but restore it after another task overwrites ignored output", async () => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  const task = (id: string, profile: string, expected = profile) =>
    taskFixture({
      id,
      setupChecks: [
        {
          name: "select",
          command: `printf ${profile} >> out/order && echo ${profile} > out/profile`,
        },
      ],
      checks: [{ name: "check", command: `grep ${expected} out/profile` }],
    })
  const tasks = [
    task("first", "A"),
    task("second", "A"),
    task("third", "B"),
    task("last", "A"),
    task("stale", "A", "B"),
  ]
  const gates = integrationChecks({ ...plan, tasks }, parseFactoryConfig(""))
  const results = await runGates(gates, root, noop, {
    rejectCheckoutChanges: true,
    continueAfterFailure: true,
  })
  expect(results.map(({ passed }) => passed)).toEqual([true, true, true, true, false])
  expect(await readFile(join(root, "out", "order"), "utf8")).toBe("ABA")
  const restored = required(gates.at(-2), "restored gate")
  expect((await reusableProof(restored, root)).proof?.passed).toBe(true)
  const stale = required(gates.at(-1), "stale gate")
  expect((await reusableProof(stale, root)).proof).toBeUndefined()
})

async function configuredCheckout() {
  const root = await checkout()
  const config = join(root, "out", "config")
  await mkdir(join(root, "out"))
  await writeFile(config, "ready\n")
  const setup = { name: "configure", command: "grep ready out/config", inputs: ["out/config"] }
  const gate: Gate = { name: "read", command: "cat input", setup: [setup] }
  return { root, config, setup, gate }
}

test("a fresh sweep reruns a shared build step after its preceding setup changes", async () => {
  const { root } = await configuredCheckout()
  const build = { name: "build", command: "cp out/profile out/built" }
  const gates = ["A", "B"].map((profile) => ({
    name: profile,
    command: `grep ${profile} out/built`,
    setup: [
      { name: "select", command: `echo ${profile} > out/profile`, inputs: ["out/config"] },
      build,
    ],
  }))
  const results = await runGates(gates, root, noop, {
    rejectCheckoutChanges: true,
    bypassCache: true,
  })
  expect(results.map(({ passed }) => passed)).toEqual([true, true])
})

test("a failed setup cannot leave its successful prefix marked as prepared", async () => {
  const { root } = await configuredCheckout()
  const select = { name: "select", command: "echo A > out/profile" }
  const fail = { name: "replace", command: "echo B > out/profile && exit 1" }
  const gates = [
    { name: "first", command: "touch out/ran", setup: [select, fail] },
    { name: "next", command: "grep A out/profile", setup: [select] },
  ]
  const [first, next] = await runGates(gates, root, noop, {
    rejectCheckoutChanges: true,
    continueAfterFailure: true,
  })
  expect(first).toMatchObject({ passed: false, preparation: true })
  expect(first?.output).toContain("replace")
  expect(await Bun.file(join(root, "out", "ran")).exists()).toBe(false)
  expect(next?.passed).toBe(true)
})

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
