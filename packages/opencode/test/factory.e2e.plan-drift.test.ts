import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { gitOk } from "@makina/core/git.ts"
import {
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
  WHITESPACE_CHECK,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a live run's active phase is never rewritten by a refused start", async () => {
  const h = await harness("live-integration", "true", {
    develop: DEVELOP,
    review: ACCEPT,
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

test("a final plan gate that edits the plan record fails the plan closed without landing", async () => {
  const marker = "final-gate-count"
  const h = await harness("record-drift-gate", "true", {
    develop: DEVELOP,
    review: ACCEPT,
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
  writeFileSync("${PLAN_RECORD_PATH}/ARCHITECTURE.md", "gate drift\\n")
}
`,
  )
  await gitOk(h.root, ["add", "checks/record-gate.ts"])
  await gitOk(h.root, ["commit", "-qm", "test: final gate fixture"])
  h.config.gates = [WHITESPACE_CHECK, { name: "record", command: "bun run checks/record-gate.ts" }]
  const report = await h.run()
  expect(report).toStartWith("failed: ")
  expect(report).toContain("final plan gate record failed")
  expect(report).toContain("the plan branch")
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
})
