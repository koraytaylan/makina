import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { shellQuote } from "../src/execution.ts"
import { probeSandbox } from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import { scratchDirectories } from "./execution.ts"

/** Longer than the sandbox probe's own 10-second bound, so the host ends it by timeout. */
const TIMED_OUT_PROBE_TEST_MS = 30_000

const scratch = scratchDirectories("makina-role-probe-")

test("a probe that cannot run rejects without being memoized, so a later probe checks the host again", async () => {
  const home = await realpath(await scratch())
  // The build root lies under HOME/.cache/makina, fixed when the child process loads; a regular file there
  // makes that build directory uncreatable, so the probe cannot run at all until the file is removed.
  await mkdir(join(home, ".cache"), { recursive: true })
  const blocker = join(home, ".cache", "makina")
  await writeFile(blocker, "not a directory\n")
  const probing = `(async () => { const { rm } = await import("node:fs/promises"); const { probeSandbox } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/roleConfinement.ts"))}); const outcome = (value) => (typeof value === "boolean" ? "answered" : "rejected"); const broken = await probeSandbox(${JSON.stringify(home)}, "test-role-sandbox-recheck", "true").then(outcome, outcome); await rm(${JSON.stringify(blocker)}); const recovered = await probeSandbox(${JSON.stringify(home)}, "test-role-sandbox-recheck", "true").then(outcome, outcome); console.log(JSON.stringify([broken, recovered])) })()`
  const run = await runShell(
    home,
    `HOME=${shellQuote(home)} ${shellQuote(process.execPath)} -e ${shellQuote(probing)}`,
  )
  expect(run.code).toBe(0)
  expect(JSON.parse(run.output.trim())).toEqual(["rejected", "answered"])
})

test(
  "a probe the host ends by timeout rejects without being memoized, so the next probe checks the host again",
  async () => {
    const key = "test-role-sandbox-timeout"
    await expect(probeSandbox(process.cwd(), key, "sleep 60")).rejects.toThrow(
      "did not run to its own exit",
    )
    expect(await probeSandbox(process.cwd(), key, "true")).toBe(true)
  },
  TIMED_OUT_PROBE_TEST_MS,
)

test("a probe whose command cannot be spawned rejects without being memoized", async () => {
  const key = "test-role-sandbox-spawn"
  await expect(probeSandbox(process.cwd(), key, "echo a\u0000b")).rejects.toThrow(
    "did not run to its own exit",
  )
  expect(await probeSandbox(process.cwd(), key, "true")).toBe(true)
})

test("a probe that runs to its own non-zero exit is a memoized absence of the sandbox", async () => {
  const key = "test-role-sandbox-absent"
  expect(await probeSandbox(process.cwd(), key, "exit 3")).toBe(false)
  expect(await probeSandbox(process.cwd(), key, "true")).toBe(false)
})
