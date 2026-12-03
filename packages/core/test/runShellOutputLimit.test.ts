/** A gate that writes more than the output limit: its run is ended, and what it wrote is kept bounded and well formed. */
import { expect, test } from "bun:test"
import process from "node:process"
import { runShell } from "../src/runShell.ts"

const OUTPUT_LIMIT_BYTES = 67_108_864
const OUTPUT_LIMIT_EXIT_CODE = 124
const OMITTED_NOTE = /^\[\d+ earlier output bytes omitted\]\n/u
/** The retained tail plus one pipe chunk and the note, far below the 64 MiB run bound. */
const RETAINED_LIMIT_BYTES = 5_000_000
const SCALAR_RUN_LENGTH = 1024
const REPLACEMENT_CHARACTER = "\uFFFD"
/**
 * Longest a test that fills the whole output limit may take: 64 MiB through a pipe takes about a second on an idle
 * machine and several times the default five while the whole suite runs beside it.
 */
const LARGE_OUTPUT_TEST_MS = 60_000

test(
  "gate output overflow stays bounded",
  async () => {
    const result = await runShell(process.cwd(), `head -c ${OUTPUT_LIMIT_BYTES + 1} /dev/zero`)
    expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
    const diagnostic = `\ngate output exceeded ${OUTPUT_LIMIT_BYTES} bytes; process group terminated`
    expect(result.output.endsWith(diagnostic)).toBe(true)
    expect(result.output).toMatch(OMITTED_NOTE)
    expect(result.output.length).toBeLessThan(RETAINED_LIMIT_BYTES)
  },
  LARGE_OUTPUT_TEST_MS,
)

test(
  "output truncated inside a multibyte scalar drops the partial scalar",
  async () => {
    const command = `head -c ${OUTPUT_LIMIT_BYTES - 1} /dev/zero | tr '\\0' a; printf '\\360\\237\\230\\200'`
    const result = await runShell(process.cwd(), command)
    expect(result.code).toBe(OUTPUT_LIMIT_EXIT_CODE)
    expect(result.output).not.toContain(REPLACEMENT_CHARACTER)
    expect(result.output).toContain("a".repeat(SCALAR_RUN_LENGTH))
  },
  LARGE_OUTPUT_TEST_MS,
)
