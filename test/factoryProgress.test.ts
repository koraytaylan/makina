import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadFactoryProgress, renderTaskProgress, taskProgress } from "../src/factoryProgress.ts"

async function writeProgressFixture(root: string, slug: string): Promise<string> {
  const planDir = join(root, "docs", "plans", slug)
  const tasksDir = join(planDir, "tasks")
  const stateDir = join(root, ".makina", "factory", slug)
  await mkdir(tasksDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), "# Progress plan\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone.\n\n## State\n\nNone.\n\n## Untrusted inputs\n\nNone.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# Progress\n")
  const tasks: [string, boolean][] = [
    ["first", false],
    ["second", false],
    ["gated", true],
  ]
  await Promise.all(
    tasks.map(([id, gated]) =>
      writeFile(
        join(tasksDir, `0101-${id}.md`),
        `---\nid: ${id}\ntitle: ${id}\nworkstream: "0101"\nkind: task\ndepends_on: []\ngated: ${gated}\ntouches: [src/${id}.ts]\nstatus: todo\nmerged_as: ""\n---\n**Steps:**\n1. Build ${id}.\n\n- **Done when:** verify ${id} output.\n`,
      ),
    ),
  )
  return stateDir
}

describe("factory task progress", () => {
  test("counts runnable tasks completed in the checkpoint and plan", () => {
    const progress = taskProgress(
      [
        { id: "first", gated: false, status: "todo" },
        { id: "second", gated: false, status: "done" },
        { id: "third", gated: false, status: "todo" },
        { id: "gate", gated: true, status: "todo" },
      ],
      { first: { stage: "done" } },
    )

    expect(progress).toEqual({ completed: 2, total: 3 })
  })

  test("renders a bounded bar with the task count", () => {
    expect(renderTaskProgress({ completed: 3, total: 8 })).toBe("███░░░░░░░ 3/8 tasks")
    expect(renderTaskProgress({ completed: 20, total: 8 })).toBe("██████████ 8/8 tasks")
  })

  test("loads active run progress for its invoking session", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-"))
    try {
      const slug = "0001-progress"
      const stateDir = await writeProgressFixture(root, slug)
      const invokingSessionId = "session-1"
      await writeFile(
        join(stateDir, "state.json"),
        JSON.stringify({
          slug,
          planDir: `docs/plans/${slug}`,
          baseBranch: "main",
          base: "abc",
          planBranch: `plan/${slug}`,
          integrationWorktree: join(root, "wt"),
          startedAt: 0,
          updatedAt: 0,
          phase: "running",
          ...Object.fromEntries([["invokingSessionID", invokingSessionId]]),
          tasks: {
            first: {
              stage: "done",
              transientRetries: 0,
              gateAttempts: 0,
              reviewAttempts: 0,
              mergeAttempts: 0,
              worktree: "",
              branch: "",
            },
          },
        }),
      )

      expect(await loadFactoryProgress(root, "other-session")).toBeUndefined()
      expect(await loadFactoryProgress(root, invokingSessionId)).toEqual({
        slug,
        phase: "running",
        completed: 1,
        total: 2,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
