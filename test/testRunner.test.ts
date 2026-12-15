import { expect, test } from "bun:test"
import { cp, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"

/** How long a nested coverage run may take on a machine the whole suite loads. */
const RUNNER_TIMEOUT_MS = 15_000
/** Each test's own limit: the nested run's bound and its fixture's setup. */
const TEST_TIMEOUT_MS = 20_000
/** Exit status the coverage runner uses for a failed coverage gate. */
const GATE_FAILURE_EXIT_CODE = 1
const COVERED_SOURCE = "export function add(a: number, b: number) { return a + b }\n"
/** A second export the fixture test never calls, halving aggregate function coverage. */
const UNCOVERED_SOURCE = `${COVERED_SOURCE}export function sub(a: number, b: number) { return a - b }\n`
/** Bun config that replaces the text coverage table with an lcov file only. */
const LCOV_ONLY_BUNFIG = '[test]\ncoverageReporter = ["lcov"]\n'
const FORCE_COLOR_ENV = "FORCE_COLOR"
const TEST_PARALLEL_ENV = "MAKINA_TEST_PARALLEL"
const spacedCheckout = scratchDirectories("makina runner with spaces ")
const uncoveredCheckout = scratchDirectories("makina-runner-uncovered-")
const lcovCheckout = scratchDirectories("makina-runner-lcov-")
const coloredCheckout = scratchDirectories("makina-runner-color-")
const signalCheckout = scratchDirectories("makina-runner-signal-")
const SIGNAL_WAIT_MS = 5000
const LONG_SLEEP_MS = 60_000

/**
 * Run the real coverage runner over a one-test fixture checkout and decode its result; a run past
 * {@link RUNNER_TIMEOUT_MS} is killed and fails the test as a runner that did not finish.
 */
async function runFixture(options: {
  checkout: () => Promise<string>
  source: string
  bunfig?: string
  env?: Record<string, string>
}): Promise<{ success: boolean; exitCode: number | null; stderr: string }> {
  const root = await options.checkout()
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
  let env: Record<string, string | undefined> = Bun.env
  if (options.env !== undefined) {
    env = { ...Bun.env, ...options.env }
  }
  const runner = Bun.spawn([process.execPath, "run", "scripts/test.ts"], {
    cwd: root,
    stdout: "ignore",
    stderr: "pipe",
    env,
  })
  try {
    const [exitCode, stderr] = await within(
      Promise.all([runner.exited, new Response(runner.stderr).text()]),
      "the coverage runner to finish",
      RUNNER_TIMEOUT_MS,
    )
    return { success: exitCode === 0, exitCode, stderr }
  } finally {
    runner.kill()
  }
}

test(
  "the coverage runner works in checkout paths containing spaces",
  async () => {
    const result = await runFixture({ checkout: spacedCheckout, source: COVERED_SOURCE })
    expect(result.success).toBe(true)
    expect(result.stderr).toContain("1 pass")
  },
  TEST_TIMEOUT_MS,
)

test(
  "the coverage runner fails when aggregate coverage is below the threshold",
  async () => {
    const result = await runFixture({ checkout: uncoveredCheckout, source: UNCOVERED_SOURCE })
    expect(result.stderr).toContain("1 pass")
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(GATE_FAILURE_EXIT_CODE)
    expect(result.stderr).toContain("Aggregate coverage must be at least 80%")
  },
  TEST_TIMEOUT_MS,
)

test(
  "the coverage runner fails closed when the coverage summary is missing",
  async () => {
    const result = await runFixture({
      checkout: lcovCheckout,
      source: COVERED_SOURCE,
      bunfig: LCOV_ONLY_BUNFIG,
    })
    expect(result.stderr).toContain("1 pass")
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(GATE_FAILURE_EXIT_CODE)
    expect(result.stderr).toContain("Coverage summary is missing")
  },
  TEST_TIMEOUT_MS,
)

test(
  "the coverage runner strips ANSI color codes when FORCE_COLOR=1 and honors MAKINA_TEST_PARALLEL",
  async () => {
    const result = await runFixture({
      checkout: coloredCheckout,
      source: COVERED_SOURCE,
      env: { [FORCE_COLOR_ENV]: "1", [TEST_PARALLEL_ENV]: "1" },
    })
    expect(result.success).toBe(true)
    expect(result.stderr).toContain("1 pass")
  },
  TEST_TIMEOUT_MS,
)

const SIGNAL_POLL = { attempts: 100, intervalMs: 25 }

test(
  "the coverage runner forwards SIGTERM to child bun test workers instead of orphaning them",
  async () => {
    const root = await signalCheckout()
    const ready = join(root, "ready")
    await mkdir(join(root, "scripts"))
    await mkdir(join(root, "src"))
    await mkdir(join(root, "test"))
    await cp(new URL("../scripts/test.ts", import.meta.url), join(root, "scripts/test.ts"))
    await writeFile(join(root, "src/math.ts"), COVERED_SOURCE)
    await writeFile(
      join(root, "test/wait.test.ts"),
      `import { writeFileSync } from "node:fs"\nimport { expect, test } from "bun:test"\nimport { add } from "../src/math.ts"\nwriteFileSync(${JSON.stringify(ready)}, "started")\ntest("waits", async () => {\n  expect(add(1, 1)).toBe(2)\n  await Bun.sleep(${LONG_SLEEP_MS})\n})\n`,
    )
    const runner = Bun.spawn([process.execPath, "run", "scripts/test.ts"], {
      cwd: root,
      stdout: "ignore",
      stderr: "pipe",
    })
    try {
      expect(await pollUntil(() => Bun.file(ready).exists(), SIGNAL_POLL)).toBe(true)
      runner.kill("SIGTERM")
      const code = await within(runner.exited, "runner exit after SIGTERM", SIGNAL_WAIT_MS)
      expect(code).not.toBe(0)
    } finally {
      runner.kill("SIGKILL")
    }
  },
  TEST_TIMEOUT_MS,
)
