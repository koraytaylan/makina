import { expect, spyOn, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { required } from "@makina/core/test/required.ts"
import { savedTask } from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP } from "./factoryE2eScripts.ts"
import { everCommitted } from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

test.each([
  ["successful", "echo fixed >> README.md", "README.md"],
  [
    "failed",
    "git restore --staged --worktree README.md && git add notes.md && false",
    "README.md, notes.md",
  ],
])(
  "a %s task fix cannot rewrite an architect's changes outside the touches",
  async (_outcome, fix, paths) => {
    let restored: string[] | undefined
    const h = await harness("task-fix-takeover", "true", {
      develop: () => failedReport("Need the architect", ["Tried editing"], ["Out of scope"]),
      takeover: async (input) => {
        const checkout = checkoutOf(input.prompt)
        if (input.ordinal === 1) {
          await Bun.write(join(checkout, "README.md"), "staged\n")
          await gitOk(checkout, ["add", "README.md"])
          await Bun.write(join(checkout, "README.md"), "architect\n")
          await Bun.write(join(checkout, "notes.md"), "notes\n")
        } else {
          restored = [
            await gitOk(checkout, ["show", ":README.md"]),
            await readFile(join(checkout, "README.md"), "utf8"),
            await gitOk(checkout, ["status", "--porcelain", "--", "notes.md"]),
          ]
          await Bun.write(join(checkout, "ready"), "ok")
        }
        return DEVELOP(input)
      },
      review: ACCEPT,
    })
    h.config.developerRetries = 0
    h.config.gates.push({
      name: "style",
      scope: "task",
      command: "test -f ready || grep -qx fixed README.md",
      fix,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(await readFile(join(h.root, "README.md"), "utf8")).toBe("architect\n")
    expect(await readFile(join(h.root, "notes.md"), "utf8")).toBe("notes\n")
    expect(restored).toEqual(["staged\n", "architect\n", "?? notes.md\n"])
    expect(h.api.prompts).toContainEqual(
      expect.stringContaining(
        `outside this task's touches (${paths}), and the host undid those changes`,
      ),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop during a task fix preserves the architect's untracked work without the fix's edits",
  async () => {
    const stop = new AbortController()
    const h = await harness(
      "stopped-task-fix",
      "true",
      {
        develop: () => failedReport("Need the architect", ["Tried editing"], ["Out of scope"]),
        takeover: async (input) => {
          await Bun.write(join(checkoutOf(input.prompt), "notes.md"), "architect\n")
          return DEVELOP(input)
        },
        review: ACCEPT,
      },
      {
        signal: stop.signal,
        onTaskStage: (event) => {
          if (
            "logKind" in event &&
            event.logKind === "output" &&
            event.note?.includes("wrote-note")
          ) {
            stop.abort(new Error("stopped during the fix"))
          }
        },
      },
    )
    h.config.developerRetries = 0
    h.config.gates.push({
      name: "style",
      scope: "task",
      command: "grep -qx fixed notes.md",
      fix: "echo fixed >> notes.md && echo wrote-note && sleep 30",
    })
    expect(await h.run()).toStartWith("stopped safely:")
    const task = required(await savedTask(h), "the stopped task")
    expect(await gitOk(h.root, ["show", `${task.branch}:notes.md`])).toBe("architect\n")
    expect(task.gateAttempts).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an out-of-scope edit that survives cleanup fails the task and stays out of every commit",
  async () => {
    const h = await harness("unrestored-task-fix", "true", { develop: DEVELOP, review: ACCEPT })
    const stray = "stray.txt"
    h.config.gates.push({
      name: "style",
      scope: "task",
      command: `test -f ${stray}`,
      fix: `echo fixed > ${stray}`,
    })
    const gitModule = await import("@makina/core/git.ts")
    const run = gitModule.gitOk
    const clean = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
      if (args.includes("clean") && args.includes(stray)) {
        return Promise.resolve("")
      }
      return run(cwd, args, options)
    })
    try {
      const report = await h.run()
      expect(report).toStartWith("failed:")
      expect(report).toContain(
        `could not verify cleanup of the fix for gate 'style': changes remain at ${stray}`,
      )
    } finally {
      clean.mockRestore()
    }
    const task = required(await savedTask(h), "the failed task")
    expect(task.checkoutLeft?.head).toBe(await revParse(h.root, task.branch))
    expect(await everCommitted(h, task.branch)).not.toContain(stray)
    expect(await readFile(join(task.worktree, stray), "utf8")).toBe("fixed\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
