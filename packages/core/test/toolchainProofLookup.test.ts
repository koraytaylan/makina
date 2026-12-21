import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { runGates } from "../src/gates.ts"
import { revParse } from "../src/gitRepository.ts"
import { noop } from "../src/noop.ts"
import { readinessKey } from "../src/readinessProof.ts"
import type { Gate } from "../src/types.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { fixture, lifecycleDirectories } from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures([...gatesDirectories.splice(0), ...lifecycleDirectories.splice(0)]))

const PROOF_TOOL = "makina-test-lookup-tool"

test.each([
  ["checkout", `export "PATH=$PWD/out:$PATH" && ${PROOF_TOOL}`],
  ["declared", `export P"AT"H="$PWD/out:$PATH" && ${PROOF_TOOL}`],
  ["setup", `export "PATH=$PWD/out:$PATH" && ${PROOF_TOOL}`],
  ["declared", `variable=PATH; export "$variable=$PWD/out:$PATH" && ${PROOF_TOOL}`],
  ["declared", `declare "PATH=$PWD/out:$PATH" && ${PROOF_TOOL}`],
  ["declared", `hash -p "$PWD/out/${PROOF_TOOL}" ${PROOF_TOOL} && ${PROOF_TOOL}`],
  ["declared", `variable=PATH; printf -v "$variable" '%s' "$PWD/out:$PATH"; ${PROOF_TOOL}`],
])("a %s proof runs afresh when %s can change executable lookup", async (scope, command) => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  const file = join(root, "out", PROOF_TOOL)
  await writeFile(file, "#!/bin/sh\necho original\n", { mode: EXECUTABLE_MODE })
  const tool = { name: "tool", command }
  let gate: Gate = tool
  if (scope === "declared") {
    gate = { ...tool, inputs: ["input"] }
  }
  if (scope === "setup") {
    gate = { name: "check", command: "cat input", setup: [tool] }
  }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect((await run())[0]?.passed).toBe(true)
  await writeFile(file, "#!/bin/sh\necho changed; exit 1\n")
  const [result] = await run()
  expect(result?.passed).toBe(false)
  expect(result?.output).toContain("changed")
  expect(result?.reused).toBeUndefined()
})

test("two gates with setup that changes executable lookup run setup separately", async () => {
  const root = await checkout()
  const setup = [
    {
      name: "prepare",
      command: 'export "PATH=$PWD/out:$PATH" && mkdir -p out && printf x >> out/runs',
    },
  ]
  const gates = ["first", "second"].map((name) => ({ name, command: "cat out/runs", setup }))
  const results = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
  expect(results.map((result) => result.passed)).toEqual([true, true])
  expect(await readFile(join(root, "out", "runs"), "utf8")).toBe("xx")
})

test("static exports of unrelated variables preserve proof reuse", async () => {
  const root = await checkout()
  const gate = {
    name: "check",
    command: `export FOO='two words' "BAR=one" && test "$FOO" = 'two words' && test "$BAR" = one`,
  }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect((await run())[0]?.passed).toBe(true)
  expect((await run())[0]?.reused).toBe(true)
})

test("readiness cannot reuse a proof with a quoted PATH assignment in its command or setup", async () => {
  const { root, plan } = await fixture()
  const ref = await revParse(root, "HEAD")
  const config = parseFactoryConfig("")
  const key = () => readinessKey({ root, plan, ref, approvalRef: ref, config })
  const route = required(plan.executionChecks?.[0], "bootstrap route")
  const { command } = route
  const indirect = `export "PATH=$PWD/out:$PATH" && ${command}`
  expect((await key()).reusable).toBe(true)
  route.command = indirect
  expect((await key()).reusable).toBe(false)
  route.command = command
  route.actions = [{ name: "prepare", command: indirect }]
  expect((await key()).reusable).toBe(false)
})
