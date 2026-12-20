import { afterEach, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { shellQuote } from "../src/execution.ts"
import { runGates } from "../src/gates.ts"
import { withJournal } from "../src/journal.ts"
import { noop } from "../src/noop.ts"
import { MAX_PROOF_SCRIPT_BYTES } from "../src/proofScripts.ts"
import type { Gate } from "../src/types.ts"
import { withEnv } from "./env.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import { checkout, gatesDirectories, scratchDirectory } from "./gatesFixtures.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import { withProgramStub } from "./programStub.ts"

afterEach(() => removeFixtures(gatesDirectories.splice(0)))

const PROOF_TOOL = "makina-test-gate-tool"
const BASH_STARTUP_VARIABLE = "BASH_ENV"

test.each([
  ["checkout", "./check.sh"],
  ["declared", "'./check.sh' test"],
  ["setup", "./check.sh verify"],
])(
  "a checked %s proof keys the checkout script %s even outside declared inputs",
  async (scope, command) => {
    const root = await checkout()
    const file = join(root, "check.sh")
    await writeFile(file, "#!/bin/sh\necho pass\n", { mode: EXECUTABLE_MODE })
    const tool = { name: "script", command }
    let gate: Gate = tool
    if (scope === "declared") {
      gate = { ...tool, inputs: ["input"] }
    }
    if (scope === "setup") {
      gate = { name: "check", command: "cat input", inputs: ["input"], setup: [tool] }
    }
    const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
    expect((await run())[0]?.output).toContain("pass")
    expect((await run())[0]?.reused).toBe(true)
    await writeFile(file, "#!/bin/sh\necho fail; exit 1\n")
    expect((await run())[0]).toMatchObject({
      passed: false,
      output: expect.stringContaining("fail"),
    })
  },
)

test("a script rewrite invalidates a declared proof even with identical file metadata", async () => {
  const root = await checkout()
  const file = join(root, "check.sh")
  await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: EXECUTABLE_MODE })
  const gate = { name: "script", command: "./check.sh", inputs: ["input"] }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  const signature = spyOn(await import("../src/fsPath.ts"), "statSignature").mockReturnValue(
    "unchanged",
  )
  try {
    expect((await run())[0]?.passed).toBe(true)
    expect((await run())[0]?.reused).toBe(true)
    await writeFile(file, "#!/bin/sh\nexit 1\n")
    expect((await run())[0]?.passed).toBe(false)
  } finally {
    signature.mockRestore()
  }
})

test("a shell startup file can change the script directory, so each invocation runs afresh", async () => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  await writeFile(join(root, "check.sh"), "#!/bin/sh\nexit 1\n", { mode: EXECUTABLE_MODE })
  await writeFile(join(root, "out/check.sh"), "#!/bin/sh\nexit 0\n", { mode: EXECUTABLE_MODE })
  const startup = join(root, "out/startup")
  await writeFile(startup, "cd out\n")
  const gate = { name: "script", command: "./check.sh", inputs: ["input"] }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  await withEnv({ [BASH_STARTUP_VARIABLE]: startup }, async () => {
    expect((await run())[0]?.passed).toBe(true)
    await writeFile(startup, "true\n")
    expect((await run())[0]?.passed).toBe(false)
  })
})

test.each(["checkout", "declared", "setup"])(
  "a %s proof runs afresh when Bash reads an external startup file",
  async (scope) => {
    const root = await checkout()
    const startup = join(await scratchDirectory(), "startup")
    await writeFile(startup, "export EXPECT=yes\n")
    const check = { name: "check", command: 'test "$EXPECT" = yes' }
    let gate: Gate = check
    if (scope === "declared") {
      gate = { ...check, inputs: ["input"] }
    }
    if (scope === "setup") {
      gate = { name: "check", command: "cat input", setup: [check] }
    }
    await withEnv({ [BASH_STARTUP_VARIABLE]: startup }, async () => {
      const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
      expect((await run())[0]?.passed).toBe(true)
      expect((await run())[0]?.reused).toBeUndefined()
      await writeFile(startup, "export EXPECT=no\n")
      expect((await run())[0]?.passed).toBe(false)
    })
  },
)

test("two gates run setup separately when Bash reads a startup file", async () => {
  const root = await checkout()
  const startup = join(await scratchDirectory(), "startup")
  await writeFile(startup, "true\n")
  const setup = [{ name: "prepare", command: "mkdir -p out && printf x >> out/runs" }]
  const gates = ["first", "second"].map((name) => ({ name, command: "cat out/runs", setup }))
  await withEnv({ [BASH_STARTUP_VARIABLE]: startup }, async () => {
    const results = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
    expect(results.map((result) => result.passed)).toEqual([true, true])
    expect(await readFile(join(root, "out", "runs"), "utf8")).toBe("xx")
  })
})

test("an ignored checkout script tracks its env interpreter and execute permission", async () => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  const file = join(root, "out/check")
  await writeFile(file, `#!/usr/bin/env ${PROOF_TOOL}\n`, { mode: EXECUTABLE_MODE })
  const gate = { name: "script", command: "out/check" }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  await withProgramStub(PROOF_TOOL, "echo first", async (interpreter) => {
    expect((await run())[0]?.output).toContain("first")
    expect((await run())[0]?.reused).toBe(true)
    await writeFile(interpreter, "#!/bin/sh\necho second\n")
    expect((await run())[0]?.output).toContain("second")
    await chmod(file, 0)
    expect((await run())[0]?.passed).toBe(false)
  })
})

test.each([
  ["cd out && ./check", "command"],
  ["./out/../out/check", "command"],
  ["./out/absent || true", "missing"],
  ["./out/nosuch || true", "unresolved"],
  ["./out/huge", "executable"],
  ["./alias/check", "executable"],
  ["./out/link", "executable"],
  ["./out/plain", "interpreter"],
])("an unprovable %s runs afresh with a journal reason", async (command, reason) => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  await writeFile(join(root, "out/check"), "#!/bin/sh\necho ok\n", { mode: EXECUTABLE_MODE })
  await writeFile(join(root, "out/plain"), "echo ok\n", { mode: EXECUTABLE_MODE })
  await writeFile(join(root, "out/nosuch"), "#!/usr/bin/env makina-no-such-interpreter\n", {
    mode: EXECUTABLE_MODE,
  })
  if (command === "./out/huge") {
    await writeFile(
      join(root, "out/huge"),
      `#!/bin/sh\nexit 0\n#${"x".repeat(MAX_PROOF_SCRIPT_BYTES)}`,
      { mode: EXECUTABLE_MODE },
    )
  }
  await symlink("out", join(root, "alias"))
  await symlink("check", join(root, "out/link"))
  const journal = await testJournal()
  const gate = { name: "script", command, inputs: ["input"] }
  const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
  expect((await run())[0]?.passed).toBe(true)
  const [result] = await withJournal(journal, run)
  expect(result?.passed).toBe(true)
  expect(result?.reused).toBeUndefined()
  expect(await journalOfType(journal.directory, "proof.bypass")).toMatchObject([
    { gate: gate.name, reason: expect.stringContaining(reason) },
  ])
})

test("a later gate changing an ignored script invalidates a cached checkout proof", async () => {
  const root = await checkout()
  await mkdir(join(root, "out"))
  const file = join(root, "out/check")
  await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: EXECUTABLE_MODE })
  const check = { name: "script", command: "./out/check" }
  const rewrite = { name: "rewrite", command: "echo '# changed' >> out/check" }
  const options = { rejectCheckoutChanges: true }
  expect((await runGates([check], root, noop, options))[0]?.passed).toBe(true)
  const [result] = await runGates([check, rewrite], root, noop, options)
  expect(result).toMatchObject({ reused: true, passed: false, violation: true })
  expect(result?.output).toContain("Verification environment changed during the gate sweep")
})

test.each([
  ["checkout", PROOF_TOOL],
  ["declared", PROOF_TOOL],
  ["setup", PROOF_TOOL],
  ["checkout", `if test -f input; then ${PROOF_TOOL}; fi`],
  ["declared", `if false; then true; elif true; then { "${PROOF_TOOL}"; }; fi`],
  ["setup", `for path in input; do (FLAG='two words' '${PROOF_TOOL}' "$path"); done`],
])(
  "a checked %s proof of %s reruns when the executable changes in place on an unchanged PATH",
  async (scope, command) => {
    const root = await checkout()
    const tool = { name: "tool", command }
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

test.each(["gate", "setup"])("a dynamically selected %s program prevents reuse", async (scope) => {
  const root = await checkout()
  const dynamic = { name: "dynamic", command: `tool=${PROOF_TOOL}; "$tool"` }
  let gate: Gate = dynamic
  if (scope === "setup") {
    gate = { name: "check", command: "cat input", setup: [dynamic] }
  }
  await withProgramStub(PROOF_TOOL, "echo original", async (file) => {
    const run = () => runGates([gate], root, noop, { rejectCheckoutChanges: true })
    expect((await run())[0]?.passed).toBe(true)
    expect((await run())[0]?.reused).toBeUndefined()
    await writeFile(file, "#!/bin/sh\necho changed; exit 1\n")
    const [failed] = await run()
    expect(failed?.passed).toBe(false)
    expect(failed?.output).toContain("changed")
  })
})

test("two gates run indirect setup separately even within one sweep", async () => {
  const root = await checkout()
  const setup = [{ name: "prepare", command: "sh -c 'mkdir -p out && printf x >> out/runs'" }]
  const gates = ["first", "second"].map((name) => ({ name, command: "cat out/runs", setup }))
  const results = await runGates(gates, root, noop, { rejectCheckoutChanges: true })
  expect(results.map((result) => result.passed)).toEqual([true, true])
  expect(await readFile(join(root, "out", "runs"), "utf8")).toBe("xx")
})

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
