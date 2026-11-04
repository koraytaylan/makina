import { expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { loadPlan } from "../src/plan.ts"
import { sh } from "./execution.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
  TASK_0101,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import { required } from "./required.ts"

registerFactoryE2eHooks()

test("repairs committed plan drift after acceptance and verifies again without replaying tasks", async () => {
  const h = await harness("record-repair", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      const worktree = checkoutOf(prompt)
      if (ordinal === 1) {
        await writeFile(join(worktree, PLAN_RECORD_PATH, "PLAN.md"), "# Changed scope\n")
        await writeFile(
          join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"),
          "# Changed architecture\n",
        )
        await writeFile(
          join(worktree, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md"),
          TASK_0101.replace("verify-mathmod.ts", "weakened.ts"),
        )
        await gitOk(worktree, ["add", "--", PLAN_RECORD_PATH])
        await gitOk(worktree, ["commit", "-qm", "chore: simulate committed plan drift"])
      } else {
        const repaired = await loadPlan(join(worktree, PLAN_RECORD_PATH))
        expect(repaired.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(
          true,
        )
        expect(repaired.tasks[0].doneWhen).toContain("verify-mathmod.ts")
      }
      return verdictReply("ACCEPT")
    },
  })
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("repaired plan record"))).toBe(true)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
  expect(
    (await sh(h.root, "bun run checks/verify-mathmod.ts && bun run checks/verify-mathops.ts")).code,
  ).toBe(0)
  expect(await gitOk(h.root, ["log", "--format=%s"])).toContain(
    "chore: land plan 0001-add-math-module",
  )
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
})

test("repairs a drifted preserved branch before task loading and resumes only integration", async () => {
  const h = await harness("record-repair-resume", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ({ ordinal }) => {
      let choice13: "ACCEPT" | "REJECT"
      if (ordinal === 1) {
        choice13 = "REJECT"
      } else {
        choice13 = "ACCEPT"
      }
      return verdictReply(choice13)
    },
    integrationFix: () => "No implementation edits needed.",
  })
  h.config.integrationReviewIterations = 1
  expect(await h.run()).toStartWith("failed: integration review")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  await rm(
    join(checkpoint.integrationWorktree, PLAN_RECORD_PATH, "tasks/0101-add-math-functions.md"),
  )
  await writeFile(
    join(checkpoint.integrationWorktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"),
    "drift\n",
  )
  await gitOk(checkpoint.integrationWorktree, ["add", "-A", "--", PLAN_RECORD_PATH])
  await gitOk(checkpoint.integrationWorktree, [
    "commit",
    "-qm",
    "chore: simulate preserved branch drift",
  ])
  expect(await h.run()).toStartWith("completed:")
  const repaired = await loadPlan(join(h.root, PLAN_RECORD_PATH))
  expect(repaired.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
  expect(
    h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
  ).toHaveLength(2)
  expect(h.logs.some((line) => line.includes("repaired plan record"))).toBe(true)
})

test.each(["accept", "gate-failure"])(
  "interrupted integration edits survive resume and require fresh proof: %s",
  async (outcome) => {
    const h = await harness(`dirty-integration-${outcome}`, "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: async ({ ordinal, prompt }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            { title: "missing integration fix", severity: "major", file: "docs/unaccepted.md" },
          ])
        }
        expect(prompt).toContain("unaccepted integration fix")
        expect(await gitOk(checkoutOf(prompt), ["status", "--porcelain"])).toBe("")
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "unaccepted.md"),
          "unaccepted integration fix\n",
        )
        throw new Error("simulated interrupted integration report delivery")
      },
    })
    await expect(h.run()).rejects.toThrow("simulated interrupted integration")
    const checkpoint = required(await loadCheckpoint(h.root, "0001-add-math-module"), "checkpoint")
    expect(checkpoint.phase).toBe("failed")
    expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
    const base = await revParse(h.root, "HEAD")
    if (outcome === "gate-failure") {
      h.config.gates = [{ name: "fresh-proof", command: "false" }]
    }
    if (outcome === "accept") {
      const head = await revParse(checkpoint.integrationWorktree, "HEAD")
      const release = await acquireLock(h.root, "0001-add-math-module")
      try {
        await expect(h.run()).rejects.toThrow("appears active")
        expect(await revParse(checkpoint.integrationWorktree, "HEAD")).toBe(head)
        expect(await gitOk(checkpoint.integrationWorktree, ["status", "--porcelain"])).not.toBe("")
      } finally {
        await release()
      }
      expect(await h.run()).toStartWith("completed:")
      expect(await Bun.file(join(h.root, "docs", "unaccepted.md")).text()).toContain(
        "unaccepted integration fix",
      )
    } else {
      await expect(h.run()).rejects.toThrow("simulated interrupted integration")
      expect(await revParse(h.root, "HEAD")).toBe(base)
      expect(
        h.api.created.filter((entry) =>
          String(entry.title).startsWith("Architect: integration review"),
        ),
      ).toHaveLength(1)
    }
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks).toEqual(checkpoint.tasks)
    expect(
      h.logs.some((line) => line.includes("Preserved unaccepted interrupted integration edits")),
    ).toBe(true)
    expect(
      h.api.prompts.filter((prompt) => prompt.startsWith("You are the factory developer")),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run whose host process ended mid-integration is recorded as stopped and resumes its edits",
  async () => {
    const h = await harness("abandoned-integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal > 1) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [
          { title: "missing integration fix", severity: "major", file: "docs/unaccepted.md" },
        ])
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "unaccepted.md"),
          "unaccepted integration fix\n",
        )
        throw new Error("simulated host process exit during the fix pass")
      },
    })
    await expect(h.run()).rejects.toThrow("simulated host process exit")
    // A killed host never records its stop: the checkpoint keeps its active phase.
    const killed = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!killed) {
      throw new Error("the failed run saved no checkpoint")
    }
    killed.phase = "integrating"
    killed.failureReason = undefined
    await saveCheckpoint(h.root, killed)
    expect(await gitOk(killed.integrationWorktree, ["status", "--porcelain"])).not.toBe("")
    expect(await h.run()).toStartWith("completed:")
    expect(h.logs).toContainEqual(
      expect.stringContaining("was still integrating when its host process ended"),
    )
    expect(
      h.logs.some((line) => line.includes("Preserved unaccepted interrupted integration edits")),
    ).toBe(true)
    expect(await Bun.file(join(h.root, "docs", "unaccepted.md")).text()).toContain(
      "unaccepted integration fix",
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)
