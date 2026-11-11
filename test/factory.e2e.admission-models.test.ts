import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "../src/checkpoint.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { parseModelRef } from "../src/opencode/modelGrammar.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  MODELS_REVIEWER_ONLY,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { preflightStarted } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a chat without a selected model is refused before any preflight witness or milestone", async () => {
  const h = await harness("no-selection-preflight", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  h.api.parentModel = undefined
  await expect(h.run()).rejects.toThrow("select a model in the main chat")
  expect(preflightStarted(h.api)).toBe(false)
  expect(
    h.logs.filter((line) => line.startsWith("Preflight '") || line.startsWith("Execution '")),
  ).toEqual([])
  expect(h.api.created).toEqual([])
})

test(
  "a fully pinned role configuration runs without a main-chat model selection",
  async () => {
    const h = await harness(
      "pinned-without-selection",
      "true",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_ALL },
    )
    h.api.parentModel = undefined
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    const modelsFor = (prefix: string) =>
      new Set(
        h.api.created
          .filter((entry) => String(entry.title).startsWith(prefix))
          .map((entry) => JSON.stringify(entry.model)),
      )
    expect(modelsFor("Task orchestrator:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" })]),
    )
    expect(modelsFor("Developer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "dev-model" })]),
    )
    expect(modelsFor("Reviewer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "rev-model" })]),
    )
    // Integration review is a reviewer's work, so an architect session never starts without a takeover.
    expect(modelsFor("Architect:")).toEqual(new Set())
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a dashboard stop written after admission but before the run begins names its source", async () => {
  const h = await harness("stop-before-start", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // The fresh run's local settings migration commits on the base after
  // admission; a post-commit hook writes the dashboard's marker right then.
  const marker = stopRequestPath(h.root, "0001-add-math-module")
  const hooks = join(h.root, ".git", "makina-test-hooks")
  await mkdir(hooks, { recursive: true })
  await writeFile(
    join(hooks, "post-commit"),
    `#!/bin/sh\nif [ "$(git log -1 --format=%s)" = "chore: ignore makina factory settings" ]; then\n  printf '{"source":"dashboard","requestedAt":1}\\n' > '${marker}'\nfi\n`,
    { mode: 0o755 },
  )
  await gitOk(h.root, ["config", "core.hooksPath", hooks])
  const report = await h.run()
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toBe(
    "chore: ignore makina factory settings\n",
  )
  expect(report).toStartWith("stopped safely before starting: ")
  expect(report).toContain("dashboard")
  expect(report).not.toContain("implementation was interrupted")
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
})

test("a fresh run whose base checkout turns dirty after admission logs the deferred migration", async () => {
  const h = await harness("migration-deferred", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  // The admitted run announces its role models before the migration; a user
  // edit landing then must defer the migration, never be swept into it.
  h.api.synthetic = (input) => {
    if (String(input.text).includes("Models: orchestrator ")) {
      writeFileSync(join(h.root, "untracked.txt"), "user data\n")
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  // Landing later refuses the same dirty base instead of sweeping the edit in.
  await expect(h.run()).rejects.toThrow("has uncommitted changes; preserving user work")
  expect(h.logs).toContain(
    "local settings migration deferred until after landing: the base checkout has uncommitted changes",
  )
  expect(await gitOk(h.root, ["log", "--format=%s"])).not.toContain(
    "chore: ignore makina factory settings",
  )
})

test("an unavailable inherited model refuses before preflight, naming the inheriting role", async () => {
  const h = await harness(
    "inherited-unavailable",
    "true",
    { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
    {
      configText: MODELS_REVIEWER_ONLY,
      modelExists: async (model) => parseModelRef(model).id !== "parent-model",
    },
  )
  await expect(h.run()).rejects.toThrow(
    "refused: orchestrator/developer/architect model test/parent-model#high is unavailable; select an available main-chat model or orchestrator/developer/architect override",
  )
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})
