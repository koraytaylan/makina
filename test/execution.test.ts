import { afterEach, expect, test } from "bun:test"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildDirectory, executionEnvironment, removeBuildDirectory } from "../src/execution.ts"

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
