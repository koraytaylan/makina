import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import process from "node:process"
import { shellQuote } from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-probe-")

test("a probe that cannot start is an unavailable sandbox, not a rejected sandbox check", async () => {
  const home = await realpath(await scratch())
  // The build root lies under HOME/.cache/makina, which the child process reads from HOME at start; a regular
  // file there makes that build directory unwritable, so the probe's shell cannot start.
  await mkdir(join(home, ".cache"), { recursive: true })
  await writeFile(join(home, ".cache", "makina"), "not a directory\n")
  const probing = `(async () => { const { probeSandbox } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/roleConfinement.ts"))}); console.log(String(await probeSandbox(${JSON.stringify(home)}, "test-role-sandbox-unstartable", "true"))) })()`
  const run = await runShell(
    home,
    `HOME=${shellQuote(home)} ${shellQuote(process.execPath)} -e ${shellQuote(probing)}`,
  )
  expect(run.code).toBe(0)
  expect(run.output.trim()).toBe("false")
})
