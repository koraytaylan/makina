import process from "node:process"
import { fileURLToPath } from "node:url"

const COVERAGE_THRESHOLD_PERCENT = 80

const result = Bun.spawnSync(["bun", "test", "--coverage"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdout: "pipe",
  stderr: "pipe",
})

const output = new TextDecoder().decode(result.stdout)
const errors = new TextDecoder().decode(result.stderr)
const report = `${output}\n${errors}`
process.stdout.write(output)
process.stderr.write(errors)

if (!result.success) {
  process.exit(result.exitCode ?? 1)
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
