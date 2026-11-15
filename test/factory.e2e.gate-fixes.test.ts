import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { statusClean } from "../src/gitStatus.ts"
import { GATE_CORRECTION_LEAD } from "../src/prompts.ts"
import { INTEGRATION_WORKTREE_PATH, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The closing line the style gates require, which a developer never writes. */
const FORMATTED = "// formatted"

/** A style check on `file` with the fix that appends the line it requires. */
function styleGate(file: string) {
  return {
    command: `test ! -f ${file} || grep -qx '${FORMATTED}' ${file}`,
    fix: `printf '${FORMATTED}\\n' >> ${file}`,
  }
}

test(
  "a task gate's approved fix corrects the task's work without a correction turn, and its edit is reviewed and landed",
  async () => {
    const h = await harness("task-gate-fix", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.gates.push({ name: "style", scope: "task", ...styleGate("src/mathmod.ts") })
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.logs.filter((line) => line.includes("gate 'style': the host applied its approved fix")),
    ).toHaveLength(1)
    // The fix is the host's: no developer was asked to correct the gate.
    expect(h.api.prompts.some((prompt) => prompt.includes(GATE_CORRECTION_LEAD))).toBe(false)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.gateAttempts).toBe(0)
    expect(task?.gateCorrections ?? 0).toBe(0)
    // The reviewer judged the fixed work, and the fixed work is what landed.
    const reviews = h.api.prompts.filter((prompt) => prompt.includes(`+${FORMATTED}`))
    expect(reviews.length).toBeGreaterThan(0)
    expect(await readFile(join(h.root, "src", "mathmod.ts"), "utf8")).toEndWith(`${FORMATTED}\n`)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate's approved fix is committed on the plan branch and the fixed tree is judged again and landed",
  async () => {
    const h = await harness("plan-gate-fix", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.gates.push({ name: "plan-style", ...styleGate("src/mathops.ts") })
    expect(await h.run()).toStartWith("completed:")
    const sweep = h.logs.slice(h.logs.findIndex((line) => line.includes("final plan gates")))
    expect(sweep.filter((line) => line.includes("gate 'plan-style': started"))).toHaveLength(2)
    expect(
      sweep.some((line) => line.includes("committed the approved fix of gate 'plan-style'")),
    ).toBe(true)
    expect(await readFile(join(h.root, "src", "mathops.ts"), "utf8")).toEndWith(`${FORMATTED}\n`)
    expect(await statusClean(h.root)).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate's fix that changes plan records fails the plan closed and leaves the plan checkout as it was",
  async () => {
    const h = await harness("plan-gate-fix-records", "true", { develop: DEVELOP, review: ACCEPT })
    const style = styleGate("src/mathops.ts")
    h.config.gates.push({
      name: "plan-style",
      command: style.command,
      fix: `${style.fix} && echo forged >> docs/plans/${PLAN_SLUG}/STATUS.md`,
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("final plan gate plan-style failed")
    expect(report).toContain(
      "The approved fix of gate 'plan-style' changed protected plan records; a fix may only rewrite project files.",
    )
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await readFile(join(integration, "src", "mathops.ts"), "utf8")).not.toContain(FORMATTED)
    expect(
      await readFile(join(integration, "docs", "plans", PLAN_SLUG, "STATUS.md"), "utf8"),
    ).not.toContain("forged")
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
