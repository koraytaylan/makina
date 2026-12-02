import { afterEach, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { fixtureScratchRoot } from "@makina/core/execution.ts"

const RUNNER_TIMEOUT_MS = 10_000
/** Exit status the coverage runner uses for a failed coverage gate. */
const GATE_FAILURE_EXIT_CODE = 1
const COVERED_SOURCE = "export function add(a: number, b: number) { return a + b }\n"
/** A second export the fixture test never calls, halving aggregate function coverage. */
const UNCOVERED_SOURCE = `${COVERED_SOURCE}export function sub(a: number, b: number) { return a - b }\n`
/** Bun config that replaces the text coverage table with an lcov file only. */
const LCOV_ONLY_BUNFIG = '[test]\ncoverageReporter = ["lcov"]\n'
let root = ""
afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
})

/** Run the real coverage runner over a one-test fixture checkout and decode its result. */
async function runFixture(options: {
  prefix: string
  source: string
  bunfig?: string
}): Promise<{ success: boolean; exitCode: number | null; stderr: string }> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), options.prefix))
  await mkdir(join(root, "scripts"))
  await mkdir(join(root, "src"))
  await mkdir(join(root, "test"))
  await cp(new URL("../scripts/test.ts", import.meta.url), join(root, "scripts/test.ts"))
  await writeFile(join(root, "src/math.ts"), options.source)
  await writeFile(
    join(root, "test/math.test.ts"),
    'import { expect, test } from "bun:test"\nimport { add } from "../src/math.ts"\ntest("add", () => expect(add(1, 1)).toBe(2))\n',
  )
  if (options.bunfig !== undefined) {
    await writeFile(join(root, "bunfig.toml"), options.bunfig)
  }
  const result = Bun.spawnSync([process.execPath, "run", "scripts/test.ts"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: RUNNER_TIMEOUT_MS,
  })
  return {
    success: result.success,
    exitCode: result.exitCode,
    stderr: new TextDecoder().decode(result.stderr),
  }
}

test("the coverage runner works in checkout paths containing spaces", async () => {
  const result = await runFixture({
    prefix: "makina runner with spaces ",
    source: COVERED_SOURCE,
  })
  expect(result.success).toBe(true)
  expect(result.stderr).toContain("1 pass")
})

test("the coverage runner fails when aggregate coverage is below the threshold", async () => {
  const result = await runFixture({ prefix: "makina-runner-uncovered-", source: UNCOVERED_SOURCE })
  expect(result.stderr).toContain("1 pass")
  expect(result.success).toBe(false)
  expect(result.exitCode).toBe(GATE_FAILURE_EXIT_CODE)
  expect(result.stderr).toContain("Aggregate coverage must be at least 80%")
})

test("the coverage runner fails closed when the coverage summary is missing", async () => {
  const result = await runFixture({
    prefix: "makina-runner-lcov-",
    source: COVERED_SOURCE,
    bunfig: LCOV_ONLY_BUNFIG,
  })
  expect(result.stderr).toContain("1 pass")
  expect(result.success).toBe(false)
  expect(result.exitCode).toBe(GATE_FAILURE_EXIT_CODE)
  expect(result.stderr).toContain("Coverage summary is missing")
})
