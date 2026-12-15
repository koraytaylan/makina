import { availableParallelism } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const COVERAGE_THRESHOLD_PERCENT = 80
const EMPTY_TIMINGS = '{"version":1,"files":{}}\n'
const TERMINATING_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"]
/**
 * The per-test limit of the whole suite. It runs as many files at once as the machine has processors, so a
 * test that starts real processes takes several times what it takes alone, and on a small machine more than
 * bun's own five seconds. The limit guards against a hang and measures no speed; a file run alone keeps bun's.
 */
const SUITE_TEST_TIMEOUT_MS = 20_000

/**
 * Copy one child stream to its parent stream as each chunk arrives, so a slow
 * or hung test stays visible, while keeping the decoded text for the coverage
 * summary check after the suite exits.
 */
async function tee(stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of stream) {
    sink.write(chunk)
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

// Run the interpreter executing this script rather than whichever `bun` PATH
// resolves first. `--coverage` stays explicit although bunfig.toml enables
// coverage too: without it, removing that setting would drop the summary and
// silently disable the threshold below. Workers keep their modules across files, so a file pays for
// its tests and not for loading the whole source tree again.
const root = fileURLToPath(new URL("..", import.meta.url))
// An older bun ignores the flags below without a word and runs every file in one process, which
// takes many times as long, so a runner without them is refused up front.
const help = Bun.spawnSync([process.execPath, "test", "--help"], { stderr: "pipe" })
if (!help.stdout.toString().includes("--parallel=")) {
  process.stderr.write(
    `bun ${Bun.version} has no --parallel test runner; upgrade bun (bun upgrade) to run the suite.\n`,
  )
  process.exit(1)
}
// The last run's file durations, in the ignored coverage directory, start the slowest files first,
// so no slow file begins late and leaves the other workers idle.
const timings = Bun.file(join(root, "coverage", "test-timings.json"))
if (!(await timings.exists())) {
  await Bun.write(timings, EMPTY_TIMINGS)
}
const proc = Bun.spawn(
  [
    process.execPath,
    "test",
    "--coverage",
    `--parallel=${availableParallelism()}`,
    "--no-isolate",
    `--timeout=${SUITE_TEST_TIMEOUT_MS}`,
    `--timings=${timings.name}`,
    "--update-timings",
  ],
  {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  },
)

const forwardSignal = (signal: NodeJS.Signals): void => {
  proc.kill(signal)
}
for (const signal of TERMINATING_SIGNALS) {
  process.on(signal, forwardSignal)
}

let output = ""
let errors = ""
let exitCode: number
try {
  ;[output, errors, exitCode] = await Promise.all([
    tee(proc.stdout, process.stdout),
    tee(proc.stderr, process.stderr),
    proc.exited,
  ])
} finally {
  for (const signal of TERMINATING_SIGNALS) {
    process.off(signal, forwardSignal)
  }
}
const report = `${output}\n${errors}`

if (exitCode !== 0) {
  process.exit(exitCode)
}

const aggregateCoverage = /^All files\s*\|\s*(?<functions>[\d.]+)\s*\|\s*(?<lines>[\d.]+)/mu.exec(
  report,
)
if (!aggregateCoverage?.groups) {
  process.stderr.write("Coverage summary is missing; unable to verify project coverage.\n")
  process.exit(1)
}

const functionCoverage = Number(aggregateCoverage.groups.functions)
const lineCoverage = Number(aggregateCoverage.groups.lines)
if (functionCoverage < COVERAGE_THRESHOLD_PERCENT || lineCoverage < COVERAGE_THRESHOLD_PERCENT) {
  process.stderr.write(
    `Aggregate coverage must be at least ${COVERAGE_THRESHOLD_PERCENT}% for lines and functions; got ${lineCoverage}% lines and ${functionCoverage}% functions.\n`,
  )
  process.exit(1)
}
