/** Repair snapshots: shared Git control state and plan records a reviewer could change are framed. */
import { expect, test } from "bun:test"
import { appendFile, chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { repairSnapshot } from "@makina/core/repairSnapshot.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { EXECUTABLE_MODE, scratchDirectories } from "@makina/core/test/execution.ts"
import { seededRepairRepository } from "./repairHarness.ts"

const scratch = scratchDirectories("makina-repair-snapshot-")

function repository() {
  return seededRepairRepository(scratch)
}

test("repair snapshots see shared Git control edits a shell-capable reviewer could make", async () => {
  const { root } = await repository()
  const seen = new Set([await repairSnapshot(root)])
  const changes: [string, () => Promise<unknown>][] = [
    [
      "hook",
      async () => {
        await mkdir(join(root, ".git/hooks"), { recursive: true })
        await writeFile(join(root, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 0\n")
        await chmod(join(root, ".git/hooks/post-checkout"), EXECUTABLE_MODE)
      },
    ],
    ["config", () => gitOk(root, ["config", "core.hooksPath", ".git/elsewhere"])],
    [
      "exclude",
      async () => {
        await mkdir(join(root, ".git/info"), { recursive: true })
        await appendFile(join(root, ".git/info/exclude"), "hidden.txt\n")
      },
    ],
  ]
  // Each change builds on the previous ones, so they apply strictly in order.
  await forEachSequentially(changes, async ([name, change]) => {
    await change()
    const snapshot = await repairSnapshot(root)
    expect({ name, changed: !seen.has(snapshot) }).toEqual({ name, changed: true })
    seen.add(snapshot)
  })
})

test("repair snapshots frame a plan record hidden by a self-ignoring .gitignore", async () => {
  const { root } = await repository()
  const plan = join(root, "docs/plans/0001-plan")
  await mkdir(plan, { recursive: true })
  await writeFile(join(plan, ".gitignore"), "*\n")
  const before = await repairSnapshot(root)
  await writeFile(join(plan, "AUTHORIZATION.md"), "forged amendment\n")
  expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  const forged = await repairSnapshot(root)
  expect(forged).not.toBe(before)
  await writeFile(join(plan, "AUTHORIZATION.md"), "another forged amendment\n")
  expect(await repairSnapshot(root)).not.toBe(forged)
})
