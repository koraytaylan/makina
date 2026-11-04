import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import { runExecutionChecks } from "../src/executionWitness.ts"
import { gitOk } from "../src/git.ts"
import type { Gate } from "../src/types.ts"
import { EXECUTABLE_MODE, removeFixtures } from "./execution.ts"
import {
  EXPECTED_EXECUTION_ROUTES,
  executionChecks,
  fixture,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  READ_WRITE_MODE,
  snapshotRepository,
} from "./lifecycleFixtures.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("a constraint check that rewrites a tracked file fails by name before later proofs run", async () => {
  const { root } = await fixture()
  const first = "src/first.ts"
  const second = "src/second.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, first), "export const first = 1\n")
  await writeFile(join(root, second), "export const second = 2\n")
  const checks = executionChecks().map((check) => ({
    ...check,
    constraints: check.tasks.map((task) => ({
      task,
      name: "format",
      sources: [first, second],
      checks: [
        { name: "format-write", command: `printf '//' >> ${second}` },
        { name: "second-bytes", command: `git diff --quiet HEAD -- ${second}` },
      ],
    })),
  }))
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    "gate 'bootstrap/format/format-write' changed project files or Git state",
  )
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

/** Exact single-line content of the glob-named constraint source. */
const ROUTE_SOURCE = "export const route = 1"

test("constraint sources with glob characters are compared literally, never as patterns", async () => {
  const { root } = await fixture()
  await writeFile(join(root, "i"), "unrelated\n")
  await writeFile(join(root, "[id]"), `${ROUTE_SOURCE}\n`)
  const touch: Gate = { name: "touch-unrelated", command: "printf x >> i", scope: "task" }
  const checks = executionChecks().map((check) => {
    let choice11: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice11 = { actions: [INITIAL, touch] }
    } else {
      choice11 = {}
    }
    return {
      ...check,
      ...choice11,
      constraints: check.tasks.map((task) => ({
        task,
        name: "route-source",
        sources: ["[id]"],
        checks: [{ name: "route-bytes", command: `grep -qx '${ROUTE_SOURCE}' '[id]'` }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  expect(await runExecutionChecks(root, plan, () => undefined)).toHaveLength(
    EXPECTED_EXECUTION_ROUTES,
  )
})

test("checkout snapshots see tracked mode changes and untracked link retargeting", async () => {
  const repository = await snapshotRepository()
  const clean = await checkoutSnapshot(repository)
  await chmod(join(repository, "tracked.txt"), EXECUTABLE_MODE)
  const executable = await checkoutSnapshot(repository)
  expect(executable).not.toBe(clean)
  await chmod(join(repository, "tracked.txt"), READ_WRITE_MODE)
  expect(await checkoutSnapshot(repository)).toBe(clean)
  await symlink("tracked.txt", join(repository, "link"))
  const linked = await checkoutSnapshot(repository)
  expect(linked).not.toBe(clean)
  await rm(join(repository, "link"))
  await symlink("missing.txt", join(repository, "link"))
  expect(await checkoutSnapshot(repository)).not.toBe(linked)
})
