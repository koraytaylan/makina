import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { appendDiagnostic, DIAGNOSTICS_ROTATE_BYTES, diagnosticsPath } from "../src/diagnostics.ts"
import { XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const fixture = scratchDirectories("makina-diagnostics-")
const FIXED = new Date("2026-10-23T05:00:00.000Z")
const STAMP = FIXED.toISOString()

test("a diagnostic appends one timestamped line under the per-user state home", async () => {
  const state = await fixture()
  await withEnv({ [XDG_STATE_HOME_KEY]: state }, async () => {
    appendDiagnostic("keep-alive refreshed\nthe location", () => FIXED)
    appendDiagnostic("second event", () => FIXED)
    expect(diagnosticsPath()).toBe(join(state, "makina", "diagnostics.log"))
    expect(await readFile(diagnosticsPath(), "utf8")).toBe(
      `${STAMP} keep-alive refreshed the location\n${STAMP} second event\n`,
    )
  })
})

test("an oversized diagnostics file rotates to one previous generation", async () => {
  const state = await fixture()
  await withEnv({ [XDG_STATE_HOME_KEY]: state }, async () => {
    const path = diagnosticsPath()
    await mkdir(join(state, "makina"), { recursive: true })
    const oversized = "x".repeat(DIAGNOSTICS_ROTATE_BYTES + 1)
    await writeFile(path, oversized)
    appendDiagnostic("after rotation", () => FIXED)
    expect(await readFile(`${path}.1`, "utf8")).toBe(oversized)
    expect(await readFile(path, "utf8")).toBe(`${STAMP} after rotation\n`)
  })
})

test("a diagnostic that cannot be written never throws into the run it describes", async () => {
  const state = await fixture()
  const blocked = join(state, "not-a-directory")
  await writeFile(blocked, "")
  await withEnv({ [XDG_STATE_HOME_KEY]: blocked }, () => {
    expect(() => appendDiagnostic("lost", () => FIXED)).not.toThrow()
    return Promise.resolve()
  })
})
