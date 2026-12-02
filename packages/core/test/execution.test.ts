import { expect, test } from "bun:test"
import { access, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative, sep } from "node:path"
import {
  BUILD_KEY,
  buildDirectory,
  buildRoot,
  executionEnvironment,
  fixtureScratchRoot,
  removeBuildDirectory,
  SCRATCH_PREFIX,
  taskScratchRoot,
} from "../src/execution.ts"
import { GIT_OPTIONAL_LOCKS_KEY, TMPDIR_KEY } from "../src/externalKeys.ts"
import { runShell } from "../src/runShell.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { required } from "./required.ts"

const scratchDirectory = scratchDirectories("makina-execution-")

test("removing a checkout's build directory deletes its target output and tolerates absence", async () => {
  const root = await scratchDirectory()
  const environment = await executionEnvironment(root)
  expect(environment.scratch).toBe(
    required(environment.variables.TMPDIR, "environment variables TMPDIR"),
  )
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

test("test fixtures stay under the Makina cache whatever TMPDIR is, and the state home follows a task TMPDIR", async () => {
  const cache = join(homedir(), ".cache")
  const task = join(cache, "makina-task-probe")
  const under = await withEnv({ [TMPDIR_KEY]: task }, () =>
    Promise.resolve({ root: taskScratchRoot(), fixtures: fixtureScratchRoot() }),
  )
  expect(under).toEqual({ root: task, fixtures: join(cache, "makina", "fixtures") })
  const elsewhere = await withEnv({ [TMPDIR_KEY]: "/tmp" }, () =>
    Promise.resolve({ root: taskScratchRoot(), fixtures: fixtureScratchRoot() }),
  )
  expect(elsewhere).toEqual({ root: undefined, fixtures: join(cache, "makina", "fixtures") })
})

test("a gate's or role's Git takes no optional lock, so a status or diff never leaves an index.lock behind", async () => {
  const root = await scratchDirectory()
  const run = await runShell(root, `printf %s "$${GIT_OPTIONAL_LOCKS_KEY}"`)
  expect(run).toMatchObject({ code: 0, output: "0" })
  const environment = await executionEnvironment(root)
  expect(environment.variables[GIT_OPTIONAL_LOCKS_KEY]).toBe("0")
  await environment.dispose()
})
