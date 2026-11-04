import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { sh } from "./execution.ts"
import { RUN_LOG, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a task reviewer cannot change source and accept its own unverified edit", async () => {
  const h = await harness("mutating-task-review", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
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
    integration: ACCEPT,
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
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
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

test("an unconfirmed coordinator finish keeps the verified task failure's recorded cause", async () => {
  const h = await harness("unconfirmed-coordinator-failure", "true", {
    develop: DEVELOP,
    review: async ({ prompt }) => {
      await writeFile(join(checkoutOf(prompt), "src/mathmod.ts"), "unverified reviewer edit\n")
      return verdictReply("ACCEPT")
    },
    integration: ACCEPT,
  })
  const coordinators = (): string[] =>
    h.api.created.flatMap((entry, index) => {
      if (String(entry.title).startsWith("Task orchestrator: 0101-add-math-functions")) {
        return [`child-${index + 1}`]
      }
      return []
    })
  const interrupt = h.api.interrupt.bind(h.api)
  const stub = spyOn(h.api, "interrupt").mockImplementation((input) => {
    if (coordinators().includes(input.sessionID)) {
      return Promise.reject(new Error("coordinator cancellation unavailable"))
    }
    return interrupt(input)
  })
  let result: string
  try {
    result = await h.run()
  } finally {
    stub.mockRestore()
  }
  const reason = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
  expect(reason?.stage).toBe("failed")
  expect(reason?.failureReason).toBeString()
  expect(reason?.failureReason).not.toContain("cannot confirm interruption")
  expect(result).toStartWith("failed:")
  expect(result).toContain(String(reason?.failureReason))
  expect(result).not.toContain("cannot confirm interruption")
  expect(
    h.api.activity.filter((entry) => String(entry.text).includes("Task add-math-functions failed")),
  ).toHaveLength(1)
  expect(
    h.logs.some((line) =>
      line.startsWith(
        `${RUN_LOG}task add-math-functions: coordinator finish unconfirmed: cannot confirm interruption`,
      ),
    ),
  ).toBe(true)
})
