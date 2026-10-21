import { afterEach, expect, test } from "bun:test"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import {
  BUILD_KEY,
  buildDirectory,
  buildRoot,
  executionEnvironment,
  removeBuildDirectory,
  SCRATCH_PREFIX,
} from "../src/execution.ts"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await removeBuildDirectory(root)
      await rm(root, { recursive: true, force: true })
    }),
  )
})

test("removing a checkout's build directory deletes its target output and tolerates absence", async () => {
  const root = await mkdtemp(join(tmpdir(), "makina-execution-"))
  roots.push(root)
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
