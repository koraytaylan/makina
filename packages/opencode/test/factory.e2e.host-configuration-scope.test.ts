import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import { gitOk, gitOkWithInput } from "@makina/core/git.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { lastBaseSubject, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** The first task of the fixture plan, whose touches claim only its own source file. */
const FIRST_TASK = "0101-add-math-functions"

/** A path a host loads code from, which a role puts into a commit without ever writing the file. */
const PLUGIN_PATH = ".opencode/plugin/x.ts"

/** The first words of the refusal a task's gate gives for a change of host configuration. */
const HOST_CONFIGURATION_REFUSED = `Changes to host configuration are refused: ${PLUGIN_PATH} is host configuration`

/** Commit `path` in `checkout` with Git plumbing alone: the index and a commit, no file written. */
async function plumbedCommit(checkout: string, path: string): Promise<void> {
  const oid = await gitOkWithInput(checkout, ["hash-object", "-w", "--stdin"], "{}\n")
  await gitOk(checkout, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`])
  await gitOk(checkout, ["commit", "-q", "-m", "test: plumbed commit"])
}

/** Take `path` out of `checkout`'s index and commit that, as a role told to undo the change would. */
async function removedCommit(checkout: string, path: string): Promise<void> {
  await gitOk(checkout, ["rm", "-q", "--cached", path])
  await gitOk(checkout, ["commit", "-q", "-m", "test: undo the plumbed commit"])
}

/** The files the base branch holds. */
function baseFiles(root: string): Promise<string> {
  return gitOk(root, ["ls-tree", "-r", "--name-only", "main"])
}

test(
  "a developer whose commit adds host configuration by plumbing fails its gates with the host configuration refusal, and the plan lands without it once it is undone",
  async () => {
    const h = await harness("host-configuration-developer", "true", {
      develop: async ({ task, ordinal, prompt }) => {
        if (task !== FIRST_TASK) {
          return devWork(prompt)
        }
        if (ordinal === 1) {
          await plumbedCommit(checkoutOf(prompt), PLUGIN_PATH)
        } else if (ordinal === 2) {
          await removedCommit(checkoutOf(prompt), PLUGIN_PATH)
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const refusals = h.api.prompts.filter((prompt) => prompt.includes(HOST_CONFIGURATION_REFUSED))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain(
      "Undo them: restore each path to what the task started from, in the index and in any commit you made; if the task cannot be done without such a change, report that as a blocker.",
    )
    expect(refusals[0]).not.toContain("outside this task's touches")
    expect(await baseFiles(h.root)).not.toContain(".opencode")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a developer's host configuration change is refused beside a change outside the touches, the host configuration sentence first",
  async () => {
    const h = await harness("host-configuration-and-touches", "true", {
      develop: async ({ task, ordinal, prompt }) => {
        if (task !== FIRST_TASK) {
          return devWork(prompt)
        }
        const checkout = checkoutOf(prompt)
        if (ordinal === 1) {
          await plumbedCommit(checkout, PLUGIN_PATH)
          await writeFile(join(checkout, "notes.md"), "stray\n")
        } else if (ordinal === 2) {
          await removedCommit(checkout, PLUGIN_PATH)
          await sh(checkout, "rm -f notes.md")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const refusal = h.api.prompts.find((prompt) => prompt.includes(HOST_CONFIGURATION_REFUSED))
    expect(refusal).toBeDefined()
    expect(refusal?.indexOf("Changes to host configuration are refused")).toBeLessThan(
      refusal?.indexOf("Changes outside this task's touches are refused: notes.md") ?? -1,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect that took the task over is refused a host configuration change by plumbing too, though its touches are not judged",
  async () => {
    const h = await harness("host-configuration-takeover", "true", {
      develop: ({ task, prompt }) => {
        if (task === FIRST_TASK) {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        return devWork(prompt)
      },
      takeover: async ({ ordinal, prompt }) => {
        const checkout = checkoutOf(prompt)
        if (ordinal === 1) {
          await plumbedCommit(checkout, PLUGIN_PATH)
        } else if (ordinal === 2) {
          await removedCommit(checkout, PLUGIN_PATH)
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.prompts.filter((prompt) => prompt.includes(HOST_CONFIGURATION_REFUSED)),
    ).toHaveLength(1)
    expect(await baseFiles(h.root)).not.toContain(".opencode")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect that took the task over may still change an ordinary file outside the touches",
  async () => {
    const h = await harness("host-configuration-takeover-ordinary", "true", {
      develop: ({ task, prompt }) => {
        if (task === FIRST_TASK) {
          return failedReport("Existing API cannot represent the input", ["Tried it"], ["Fails"])
        }
        return devWork(prompt)
      },
      takeover: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), "notes.md"), "the architect's note\n")
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    h.config.developerRetries = 0
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.prompts.some((prompt) => prompt.includes("Changes to host configuration are refused")),
    ).toBe(false)
    expect(h.api.prompts.some((prompt) => prompt.includes("outside this task's touches"))).toBe(
      false,
    )
    expect(await baseFiles(h.root)).toContain("notes.md")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task whose branch gains a host configuration commit after its review is refused at landing, merges nothing and keeps its checkout",
  async () => {
    const h = await harness("host-configuration-landing", "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    const announce = h.api.synthetic.bind(h.api)
    let moved = false
    const spy = spyOn(h.api, "synthetic").mockImplementation(async (input) => {
      if (!moved && JSON.stringify(input).includes("Task add-math-functions: land.")) {
        moved = true
        const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
        await plumbedCommit(task?.worktree ?? "", PLUGIN_PATH)
      }
      return announce(input)
    })
    let report: string
    try {
      report = await h.run()
    } finally {
      spy.mockRestore()
    }
    expect(moved).toBe(true)
    expect(report).toStartWith("failed:")
    expect(report).toContain(
      `refused: task add-math-functions branch makina/${PLAN_SLUG}/add-math-functions at `,
    )
    expect(report).toContain(
      `changes ${PLUGIN_PATH} is host configuration, which OpenCode or Claude Code loads settings, programs or code from`,
    )
    expect(report).toContain("refusing to land the task; the plan branch is unchanged")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.tasks["add-math-functions"]?.stage).toBe("failed")
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
      "chore: land task add-math-functions",
    )
    expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
    expect(await baseFiles(h.root)).not.toContain(".opencode")
    const planFiles = await gitOk(h.root, [
      "ls-tree",
      "-r",
      "--name-only",
      planBranchName(PLAN_SLUG),
    ])
    expect(planFiles).not.toContain(".opencode")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
