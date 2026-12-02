import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { sh } from "@makina/core/test/execution.ts"
import { RUN_LOG, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a task reviewer cannot change source and accept its own unverified edit", async () => {
  const h = await harness("mutating-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("a task reviewer that switches branches at the reviewed commit is refused", async () => {
  const h = await harness("branch-switching-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      // Same commit, clean tree: only the checked-out branch differs.
      await sh(checkoutOf(prompt), "git switch -q -c reviewer-side-branch")
      return verdictReply("ACCEPT")
    },
  })
  const result = await h.run()
  expect(result).toStartWith("failed:")
  expect(result).toContain("Read-only task reviewer changed the checkout")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})

test("a failure record that cannot be committed is logged while the task still fails", async () => {
  const h = await harness("unrecorded-task-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
  })
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  let refused = 0
  const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    if (options?.input?.startsWith("chore: mark task add-math-functions failed")) {
      refused += 1
      return Promise.reject(new Error("simulated failure-record commit refusal"))
    }
    return original(cwd, args, options)
  })
  let result: string
  try {
    result = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(refused).toBe(1)
  expect(result).toStartWith("failed:")
  expect(h.logs).toContain(
    `${RUN_LOG}task add-math-functions: failure record not committed: simulated failure-record commit refusal`,
  )
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  expect(checkpoint?.tasks["add-math-functions"].stage).toBe("failed")
})
