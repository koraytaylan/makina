import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { shellQuote } from "../src/execution.ts"
import { runShell } from "../src/runShell.ts"
import { scratchDirectories } from "./execution.ts"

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
