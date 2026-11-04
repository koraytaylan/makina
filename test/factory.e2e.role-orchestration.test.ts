import { expect, test } from "bun:test"
import { join } from "node:path"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { sh } from "./execution.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { validRoleTitles } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "role titles include the numbered task ID without plan slugs and retain stages",
  async () => {
    const h = await harness("task-milestones", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    const { api } = h
    expect(api.moves).toContainEqual({
      [SESSION_ID_FIELD]: "child-1",
      directory: h.root,
      delivery: "steer",
    })
    expect(
      api.activity.some((entry) => String(entry.text).includes("Orchestrator summary unavailable")),
    ).toBe(false)
    expect(
      api.titles
        .filter((entry) => entry.sessionID === "child-1")
        .map((entry) => String(entry.title).split(" · ")[0]),
    ).toEqual([
      "Task orchestrator: 0101-add-math-functions — develop",
      "Task orchestrator: 0101-add-math-functions — gate",
      "Task orchestrator: 0101-add-math-functions — review",
      "Task orchestrator: 0101-add-math-functions — land",
      "Task orchestrator: 0101-add-math-functions — done",
    ])
    expect(api.created.map((entry) => String(entry.title).split(" · ")[0])).toEqual([
      "Task orchestrator: 0101-add-math-functions",
      "Developer: 0101-add-math-functions",
      "Reviewer: 0101-add-math-functions",
      "Task orchestrator: 0102-add-negate-function",
      "Developer: 0102-add-negate-function",
      "Reviewer: 0102-add-negate-function",
      "Architect: integration review — round 1",
    ])
    expect(validRoleTitles([...api.created, ...api.titles])).toBe(true)
    expect(
      api.activity
        .filter((entry) => {
          const metadata = entry.metadata as { role?: string; stage?: string }
          return (
            entry.sessionID === "fake-parent" &&
            metadata.role === "orchestrator" &&
            metadata.stage === "done"
          )
        })
        .map((entry) => String(entry.text)),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Task add-math-functions done:"),
        expect.stringContaining("Task add-negate-function done:"),
      ]),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "happy path: gates pass and landing removes temporary worktrees",
  async () => {
    const h = await harness("happy-cleanup", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    await h.run()
    expect((await sh(h.root, "bun run checks/verify-mathmod.ts")).code).toBe(0)
    expect((await sh(h.root, "bun run checks/verify-mathops.ts")).code).toBe(0)
    expect((await sh(h.root, "git status --porcelain")).output.trim()).toBe("")
    expect((await sh(h.root, "git branch --list 'plan/*' 'makina/*'")).output.trim()).toBe("")
    expect(
      (await sh(h.root, "git worktree list --porcelain | grep -c '^worktree '")).output.trim(),
    ).toBe("1")
    const state = JSON.parse(
      await Bun.file(join(h.root, ".makina/factory/0001-add-math-module/state.json")).text(),
    )
    expect(state.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "task orchestrators themselves spawn and await workers while remaining active through every stage",
  async () => {
    const h = await harness("active-task-owners", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.taskToolCalls.filter((call) => call.owner === "child-1").map((call) => call.stage),
    ).toEqual(["develop", "gate", "review", "land"])
    expect(h.api.taskToolCalls.every((call) => call.active)).toBe(true)
    expect(
      h.api.created.every(
        (record, index) =>
          h.api.creators[index] === undefined || record.parentID === h.api.creators[index],
      ),
    ).toBe(true)
    expect(h.api.creators).toEqual([
      undefined,
      "child-1",
      "child-1",
      undefined,
      "child-4",
      "child-4",
      undefined,
    ])
    expect(h.api.activity.every((activity) => activity.sessionID === "fake-parent")).toBe(true)
    expect(h.api.promptsOf("child-1")).toHaveLength(1)
    expect(h.api.removed).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)
