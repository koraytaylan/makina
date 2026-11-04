import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import {
  PLAN_ARCHITECTURE,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a live run's active phase is never rewritten by a refused start", async () => {
  const h = await harness("live-integration", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  expect(await h.run()).toStartWith("completed:")
  const landed = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!landed) {
    throw new Error("the landed run saved no checkpoint")
  }
  landed.phase = "integrating"
  await saveCheckpoint(h.root, landed)
  const release = await acquireLock(h.root, "0001-add-math-module")
  try {
    await expect(h.run()).rejects.toThrow("appears active")
  } finally {
    await release()
  }
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("integrating")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.stopReason).toBeUndefined()
})

test("plan edits made by an integration gate trigger repair and fresh gates before review", async () => {
  const marker = "integration-gate-count"
  const h = await harness("record-repair-gate", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt }) => {
      expect(await Bun.file(join(checkoutOf(prompt), `.makina/factory/${marker}`)).text()).toBe("2")
      return verdictReply("ACCEPT")
    },
  })
  await writeFile(
    join(h.root, "checks/record-gate.ts"),
    `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
if (process.cwd().endsWith("/wt/plan")) {
  mkdirSync(".makina/factory", { recursive: true })
  const counter = ".makina/factory/${marker}"
  let count = 0
  try { count = Number(readFileSync(counter, "utf8")) } catch {}
  writeFileSync(counter, String(count + 1))
  if (count === 0) writeFileSync("${PLAN_RECORD_PATH}/ARCHITECTURE.md", "gate drift\\n")
}
`,
  )
  await gitOk(h.root, ["add", "checks/record-gate.ts"])
  await gitOk(h.root, ["commit", "-qm", "test: integration gate fixture"])
  h.config.gates = [WHITESPACE_CHECK, { name: "record", command: "bun run checks/record-gate.ts" }]
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("uncommitted plan-record edits"))).toBe(true)
  expect(
    h.api.created.filter((entry) =>
      String(entry.title).startsWith("Architect: integration review"),
    ),
  ).toHaveLength(1)
  expect(await Bun.file(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md")).text()).toBe(
    PLAN_ARCHITECTURE,
  )
})

test("a gate that edits the plan record and other files gets both repaired and restored", async () => {
  const marker = "integration-gate-byproduct-count"
  const h = await harness("record-repair-gate-byproducts", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt }) => {
      const checkout = checkoutOf(prompt)
      // The review sees the restored checkout, never the first sweep's byproducts.
      expect(await Bun.file(join(checkout, "README.md")).text()).not.toContain("gate byproduct")
      expect(await pathPresent(join(checkout, "gate-byproduct.txt"))).toBe(false)
      return verdictReply("ACCEPT")
    },
  })
  await writeFile(
    join(h.root, "checks/record-byproduct-gate.ts"),
    `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
if (process.cwd().endsWith("/wt/plan")) {
  mkdirSync(".makina/factory", { recursive: true })
  const counter = ".makina/factory/${marker}"
  let count = 0
  try { count = Number(readFileSync(counter, "utf8")) } catch {}
  writeFileSync(counter, String(count + 1))
  if (count === 0) {
    writeFileSync("${PLAN_RECORD_PATH}/ARCHITECTURE.md", "gate drift\\n")
    appendFileSync("README.md", "gate byproduct\\n")
    writeFileSync("gate-byproduct.txt", "gate byproduct\\n")
  }
}
`,
  )
  await gitOk(h.root, ["add", "checks/record-byproduct-gate.ts"])
  await gitOk(h.root, ["commit", "-qm", "test: integration gate byproduct fixture"])
  h.config.gates = [
    WHITESPACE_CHECK,
    { name: "record", command: "bun run checks/record-byproduct-gate.ts" },
  ]
  expect(await h.run()).toContain("integration review closed after 2 round(s)")
  expect(h.logs.some((line) => line.includes("uncommitted plan-record edits"))).toBe(true)
  expect(await Bun.file(join(h.root, PLAN_RECORD_PATH, "ARCHITECTURE.md")).text()).toBe(
    PLAN_ARCHITECTURE,
  )
  expect(await Bun.file(join(h.root, "README.md")).text()).not.toContain("gate byproduct")
  expect(await pathPresent(join(h.root, "gate-byproduct.txt"))).toBe(false)
})

test("recurring plan drift exhausts existing integration rounds and preserves all landed tasks", async () => {
  const h = await harness("record-repair-cap", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: async ({ prompt, ordinal }) => {
      const worktree = checkoutOf(prompt)
      await writeFile(join(worktree, PLAN_RECORD_PATH, "ARCHITECTURE.md"), `drift ${ordinal}\n`)
      await gitOk(worktree, ["add", "--", PLAN_RECORD_PATH])
      await gitOk(worktree, ["commit", "-qm", "chore: simulate recurring drift"])
      return verdictReply("ACCEPT")
    },
  })
  h.config.integrationReviewIterations = 2
  const report = await h.run()
  expect(report).toStartWith(
    "failed: integration review did not close (no integration review progress in 2 consecutive round(s)",
  )
  expect(report).toContain("last action:")
  const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  expect(checkpoint.phase).toBe("failed")
  expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
  expect(h.logs.filter((line) => line.includes("repaired plan record"))).toHaveLength(2)
  expect(await gitOk(h.root, ["rev-parse", "--verify", checkpoint.planBranch])).not.toBe("")
  expect(
    await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/run.lock")).exists(),
  ).toBe(false)
  expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
})
