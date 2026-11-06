import { availableParallelism } from "node:os"
import process from "node:process"
import { fileURLToPath } from "node:url"

const COVERAGE_THRESHOLD_PERCENT = 80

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
const parallel = `--parallel=${availableParallelism()}`
const proc = Bun.spawn([process.execPath, "test", "--coverage", parallel, "--no-isolate"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdout: "pipe",
  stderr: "pipe",
})

const [output, errors, exitCode] = await Promise.all([
  tee(proc.stdout, process.stdout),
  tee(proc.stderr, process.stderr),
  proc.exited,
])
const report = `${output}\n${errors}`

if (exitCode !== 0) {
  process.exit(exitCode)
}

const aggregateCoverage = /^All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/mu.exec(report)
if (!aggregateCoverage) {
  process.stderr.write("Coverage summary is missing; unable to verify project coverage.\n")
  process.exit(1)
}

const functionCoverage = Number(aggregateCoverage[1])
const lineCoverage = Number(aggregateCoverage[2])
if (functionCoverage < COVERAGE_THRESHOLD_PERCENT || lineCoverage < COVERAGE_THRESHOLD_PERCENT) {
  process.stderr.write(
    `Aggregate coverage must be at least ${COVERAGE_THRESHOLD_PERCENT}% for lines and functions; got ${lineCoverage}% lines and ${functionCoverage}% functions.\n`,
  )
  process.exit(1)
}
