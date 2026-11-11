import { expect, test } from "bun:test"
import { join } from "node:path"
import { PARENT_ID_KEY, PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { parseModelRef } from "../src/opencode/modelGrammar.ts"
import { sh } from "./execution.ts"
import {
  EXPECTED_SESSION_OPERATIONS,
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  MODELS_REVIEWER_ONLY,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { preflightStarted } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "per-role models: work turns run in role subagents on the configured models",
  async () => {
    const h = await harness(
      "models",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_ALL },
    )
    const report = await h.run()

    expect(report).toStartWith("completed: plan 0001-add-math-module — 2/2 task(s) landed")
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    const modelsFor = (title: string) =>
      h.api.created
        .filter((entry) => String(entry.title).includes(title))
        .map((entry) => entry.model)
    expect(modelsFor("Task orchestrator:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" },
      { [PROVIDER_ID_KEY]: "test", id: "orchestrator-model" },
    ])
    expect(modelsFor("Developer:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "dev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "dev-model" },
    ])
    expect(modelsFor("Reviewer:")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
    ])
    expect(modelsFor("Reviewer: integration review")).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
    ])
    expect(modelsFor("Architect:")).toEqual([])
    const dev = h.api.created.find(
      (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
    )
    expect(dev).toMatchObject({ [PARENT_ID_KEY]: "child-1", agent: "build" })
    expect(String((dev?.location as { directory?: string } | undefined)?.directory)).toContain(
      join(".makina", "factory", "0001-add-math-module", "wt", "add-math-functions"),
    )
    expect(dev?.permissions).toContainEqual({
      action: "edit",
      resource: "docs/plans/0001-add-math-module/**",
      effect: "deny",
    })
    expect(h.api.prompts.some((text) => text.includes("running as an isolated subagent"))).toBe(
      true,
    )
    expect(
      h.api.prompts.some((text) => text.includes("spawn a fresh read-only `explore` subagent")),
    ).toBe(false)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    // Every child is stopped and its transcript retained for inspection.
    expect(h.api.interrupted).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.removed).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
    const state = JSON.parse(
      await Bun.file(
        join(h.root, ".makina", "factory", "0001-add-math-module", "state.json"),
      ).text(),
    )
    expect(state.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "one role override: other roles still delegate on the selected parent model",
  async () => {
    const h = await harness(
      "partial-models",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      { configText: MODELS_REVIEWER_ONLY },
    )
    const report = await h.run()

    expect(report).toStartWith("completed:")
    expect(h.api.created).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(
      h.api.created
        .filter((entry) => String(entry.title).startsWith("Reviewer:"))
        .map((entry) => entry.model),
    ).toEqual([
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
      { [PROVIDER_ID_KEY]: "test", id: "rev-model" },
    ])
    expect(
      h.api.created
        .filter((entry) => !String(entry.title).startsWith("Reviewer:"))
        .every((entry) => JSON.stringify(entry.model) === JSON.stringify(h.api.parentModel)),
    ).toBe(true)
    expect(h.api.interrupted).toHaveLength(EXPECTED_SESSION_OPERATIONS)
    expect(h.api.promptsOf("fake-parent")).toEqual([])
    const gate = await sh(h.root, "bun run checks/verify-mathmod.ts")
    expect(gate.code).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a configured role model missing from the catalog refuses the run — never substitutes",
  async () => {
    const h = await harness(
      "missing-model",
      "bun run checks/verify-mathmod.ts",
      { develop: DEVELOP, review: ACCEPT, integration: ACCEPT },
      {
        configText: MODELS_REVIEWER_ONLY,
        modelExists: (model) => {
          const ref = parseModelRef(model)
          return Promise.resolve(ref.providerID !== "test" || ref.id !== "rev-model")
        },
      },
    )
    const report = await h.run()

    expect(report).toStartWith("refused:")
    expect(report).toContain('models.reviewer = "test/rev-model" is not an available model')
    expect(preflightStarted(h.api)).toBe(false)
    // Nothing was ever spawned: no session, no prompt, no substitution.
    expect(h.api.created).toHaveLength(0)
    expect(h.api.promptsOf("fake-parent")).toHaveLength(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
