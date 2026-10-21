import { expect, test } from "bun:test"
import { access, writeFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import {
  BUILD_KEY,
  buildDirectory,
  buildRoot,
  executionEnvironment,
  removeBuildDirectory,
  SCRATCH_PREFIX,
} from "../src/execution.ts"
import { scratchDirectories } from "./execution.ts"

const scratchDirectory = scratchDirectories("makina-execution-")

test("removing a checkout's build directory deletes its target output and tolerates absence", async () => {
  const root = await scratchDirectory()
  const environment = await executionEnvironment(root)
  expect(environment.scratch).toBe(environment.variables.TMPDIR!)
  // Scratch sits where the shared-state guard recognizes host scratch: <root>/<key>/scratch-*.
  const [key, scratch] = relative(buildRoot(), environment.scratch).split(sep)
  expect(key).toMatch(BUILD_KEY)
  expect(scratch).toStartWith(SCRATCH_PREFIX)
  await access(environment.scratch)
  await environment.dispose()
  await expect(access(environment.scratch)).rejects.toThrow()
  const target = environment.variables.CARGO_TARGET_DIR
  expect(target).toBe(join(buildDirectory(root), "target"))
  await Bun.write(join(target, "debug", "artifact"), "built")
  await writeFile(join(buildDirectory(root), "marker"), "kept until removal")
  await removeBuildDirectory(root)
  await expect(access(buildDirectory(root))).rejects.toThrow()
  await removeBuildDirectory(root)
})
