import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { PLAN_SLUG, runWithLandingChange } from "./factoryE2eConflictHelpers.ts"
import { PLAN_RECORD_PATH, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"
import { SHOW_UNTRACKED_FILES_KEY } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test.each([
  { name: "untracked", command: `printf forged > ${PLAN_RECORD_PATH}/FORGED.md` },
  {
    name: "self-ignoring",
    command: `printf '*\\n' > ${PLAN_RECORD_PATH}/.gitignore && printf forged > ${PLAN_RECORD_PATH}/FORGED.md`,
  },
])(
  "a task gate's $name plan-record file is refused even when status hides untracked files",
  async ({ name, command }) => {
    const h = await harness(`hidden-record-gate-${name}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    // A user's status.showUntrackedFiles=no must not hide a gate-created record from the refusal.
    await gitOk(h.root, ["config", SHOW_UNTRACKED_FILES_KEY, "no"])
    h.config.gates = [{ name: "record-addition", scope: "task", command }]
    expect(await h.run()).toContain("Task gate changed the approved plan record")
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Reviewer:"))).toBe(false)
  },
)

test.each(["uncommitted", "committed"])(
  "a late %s task edit during the landing announcement cannot bypass review",
  async (kind) => {
    const h = await harness(`late-task-edit-${kind}`, "true", { develop: DEVELOP, review: ACCEPT })
    const report = await runWithLandingChange(h, async (worktree) => {
      await writeFile(join(worktree, "src/mathmod.ts"), "late unverified edit\n")
      if (kind === "committed") {
        await commitAll(worktree, "test: advance task after review")
      }
    })
    expect(report).toContain("Task checkout changed after review")
    const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
    expect(checkpoint?.tasks["add-math-functions"]?.stage).toBe("failed")
    expect(checkpoint?.tasks["add-math-functions"]?.landingOid).toBeUndefined()
    expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain("chore: land task")
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  },
)

test.each(["user edit of a plan file", "advanced base", "switched branch"])(
  "landing preserves the checkout when implementation encounters a %s",
  async (kind) => {
    const h = await harness(`base-changed-${kind.replaceAll(" ", "-")}`, "true", {
      develop: DEVELOP,
      review: ACCEPT,
    })
    // The user's change lands between the plan's acceptance and its landing.
    const record = h.logs.push.bind(h.logs)
    h.logs.push = (...lines: string[]): number => {
      if (
        lines.some((line) =>
          line.includes("final plan gates passed on the combined tree; landing the plan"),
        )
      ) {
        if (kind === "user edit of a plan file") {
          writeFileSync(join(h.root, PLAN_RECORD_PATH, "STATUS.md"), "User edit: preserve me.\n")
        } else if (kind === "advanced base") {
          execFileSync("git", ["commit", "--allow-empty", "-qm", "test: user advanced base"], {
            cwd: h.root,
          })
        } else {
          execFileSync("git", ["switch", "-c", "user-branch"], { cwd: h.root })
        }
      }
      return record(...lines)
    }
    const refusal = await h.run().catch((error: unknown) => String(error))
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    const refusals: Record<string, string> = {
      "user edit of a plan file": `refused: the base checkout ${h.root} has uncommitted changes in 1 file that the move to `,
      "advanced base": `refused: main moved from the run's base ${shortOid(checkpoint.base)} to `,
      "switched branch": `refused: base checkout ${h.root} is on branch user-branch, not main`,
    }
    const expected = refusals[kind] ?? `unknown landing-base case ${kind}`
    expect(refusal).toContain(expected)
    expect(refusal).toContain("preserving user work and the unlanded plan branch")
    expect(checkpoint.failureReason).toContain(expected)
    const preserved: Record<string, () => Promise<void>> = {
      "user edit of a plan file": async () => {
        expect(await readFile(join(h.root, PLAN_RECORD_PATH, "STATUS.md"), "utf8")).toBe(
          "User edit: preserve me.\n",
        )
        expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe("")
        expect(await revParse(h.root, "HEAD")).toBe(checkpoint.base)
      },
      "advanced base": async () => {
        expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toContain("user advanced base")
      },
      "switched branch": async () => {
        expect(await gitOk(h.root, ["branch", "--show-current"])).toBe("user-branch\n")
      },
    }
    const checkPreserved = preserved[kind]
    if (!checkPreserved) {
      throw new Error(`unknown landing-base case ${kind}`)
    }
    await checkPreserved()
    expect(checkpoint.phase).toBe("failed")
    expect(Object.values(checkpoint.tasks).every((task) => task.stage === "done")).toBe(true)
    expect(await Bun.file(join(h.root, "src/mathmod.ts")).exists()).toBe(false)
  },
)
