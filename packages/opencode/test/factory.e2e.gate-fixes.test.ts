import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { GATE_CORRECTION_LEAD } from "@makina/core/prompts.ts"
import { INTEGRATION_WORKTREE_PATH, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP } from "./factoryE2eScripts.ts"
import { everCommitted, PLAN_BRANCH, runWithoutRestore } from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

/** The closing line the style gates require, which a developer never writes. */
const FORMATTED = "// formatted"

/** The file a failed fix leaves behind in the checkout it ran in. */
const LEFTOVER = "fix-leftover.txt"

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
    const h = await harness(
      "plan-gate-fix",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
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
  "a later gate violation prevents an earlier fix from committing the gate's edits or starting a correction",
  async () => {
    const h = await harness("mixed-violation", "true", { develop: DEVELOP, review: ACCEPT })
    h.config.planGateSeconds = 0
    h.config.gates.push(
      { name: "plan-style", ...styleGate("src/mathmod.ts") },
      { name: "stray", command: `test -f ${LEFTOVER} || touch ${LEFTOVER}` },
    )
    const report = await h.run()
    expect(report).toContain("gate 'stray' changed project files or Git state")
    expect(h.logs.some((line) => line.includes("gate 'plan-style (fix)': started"))).toBe(false)
    expect(h.api.prompts.some((prompt) => prompt.includes(GATE_CORRECTION_LEAD))).toBe(false)
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    expect(await statusClean(integration)).toBe(true)
    expect(await everCommitted(h, PLAN_BRANCH)).not.toContain(LEFTOVER)
    expect(await readFile(join(integration, "src", "mathmod.ts"), "utf8")).not.toContain(FORMATTED)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate's fix that changes plan records fails the plan closed and leaves the plan checkout as it was",
  async () => {
    const h = await harness(
      "plan-gate-fix-records",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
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

test(
  "what a refused final plan gate fix left in a plan checkout the host cannot clean is recorded before the fix runs and committed by no run: the next run removes it before it judges the plan",
  async () => {
    const h = await harness(
      "plan-gate-fix-leftovers",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
    // Only the final sweep judges the plan tree, and its gate passes on what its own failed fix leaves:
    // the run's saved state as the fix found it.
    h.config.planGateSeconds = 0
    h.config.gates.push({
      name: "plan-style",
      command: `test -f ${LEFTOVER}`,
      fix: `cp '${join(slugDir(h.root, PLAN_SLUG), "state.json")}' ${LEFTOVER} && false`,
    })
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    expect(await runWithoutRestore(h)).toStartWith("failed: final plan gates did not pass")
    const record = { kept: await revParse(integration, "HEAD"), fix: true as const }
    expect((await Bun.file(join(integration, LEFTOVER)).json()).planCorrection).toEqual(record)
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planCorrection).toEqual(record)
    expect(await h.run(), h.logs.join("\n")).toStartWith("failed: final plan gates did not pass")
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        `${PLAN_BRANCH} is back at ${shortOid(record.kept)}, the commit the host ran a gate's approved fix on`,
      ),
    )
    expect(await everCommitted(h, PLAN_BRANCH)).not.toContain(LEFTOVER)
    expect(await everCommitted(h, "main")).not.toContain(LEFTOVER)
    expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.planCorrection).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a refused fix on an unchanged tree clears its record and prevents a second run and landing",
  async () => {
    const h = await harness(
      "plan-gate-fix-unstable",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
    h.config.planGateSeconds = 0
    const marker = join(slugDir(h.root, PLAN_SLUG), "ran-once")
    h.config.gates.push({
      name: "plan-style",
      command: `test -f '${marker}' || { touch '${marker}'; false; }`,
      fix: "false",
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("The approved fix of gate 'plan-style' failed")
    expect(h.logs.filter((line) => line.includes("gate 'plan-style': started"))).toHaveLength(1)
    expect(h.api.prompts.some((prompt) => prompt.includes(GATE_CORRECTION_LEAD))).toBe(false)
    expect(await everCommitted(h, "main")).not.toContain("src/mathmod.ts")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.phase).toBe("failed")
    expect(checkpoint?.planCorrection).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task gate's fix that changes files outside the task's touches is undone and goes to an architect, never back to the developer",
  async () => {
    const h = await harness("task-gate-fix-outside", "true", { develop: DEVELOP, review: ACCEPT })
    const fix = "echo done > formatted.marker && echo stray >> README.md"
    h.config.gates.push({ name: "style", scope: "task", command: "test -f formatted.marker", fix })
    await h.run()
    // No developer was asked to correct, or retried for, what no developer can change.
    expect(h.api.prompts.some((prompt) => prompt.includes(GATE_CORRECTION_LEAD))).toBe(false)
    expect(h.logs.some((line) => line.includes("Fresh developer retry"))).toBe(false)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.gateCorrections ?? 0).toBe(0)
    // The architect that takes the task over is told what the host refused and undid.
    const takeover = h.api.prompts.find((prompt) => prompt.startsWith("You are the task architect"))
    expect(takeover).toContain("The host could not apply a gate's approved fix")
    expect(takeover).toContain(
      `The approved fix of gate 'style' (${fix}) changed files outside this task's touches (README.md, formatted.marker), and the host undid those changes.`,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a final plan gate's fix that writes host configuration fails the plan closed and leaves the plan checkout clean",
  async () => {
    const h = await harness(
      "plan-gate-fix-host-config",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { secondTask: true },
    )
    h.config.gates.push({
      name: "plan-host-cfg",
      command: "test -f .opencode/sneaky.json",
      fix: "mkdir -p .opencode && echo '{}' > .opencode/sneaky.json",
    })
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain(
      "The approved fix of gate 'plan-host-cfg' changed .opencode/sneaky.json is host configuration",
    )
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failing task fix restores staged deletions and stray files before architect takeover",
  async () => {
    let status: string | undefined
    const h = await harness(
      "failed-task-fix",
      "true",
      {
        develop: DEVELOP,
        takeover: async (input) => {
          status ??= await gitOk(checkoutOf(input.prompt), [
            "status",
            "--porcelain",
            "--",
            "README.md",
            LEFTOVER,
          ])
          return DEVELOP(input)
        },
        review: ACCEPT,
      },
      {
        prepare: async (root) => {
          await Bun.write(join(root, "README.md"), "keep this")
        },
      },
    )
    h.config.gates.push({
      name: "style",
      scope: "task",
      command: `test -f ${LEFTOVER}`,
      fix: `git rm -q README.md && echo stray > ${LEFTOVER} && false`,
    })
    await h.run()
    expect(status).toBe("")
    const takeover = h.api.prompts.find((prompt) => prompt.startsWith("You are the task architect"))
    expect(takeover).toContain("The approved fix of gate 'style' failed")
    expect(takeover).toContain("the host undid those changes")
    expect(await readFile(join(h.root, "README.md"), "utf8")).toBe("keep this")
    expect(await Bun.file(join(h.root, LEFTOVER)).exists()).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
