import { describe, expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"

describe("factory.toml parsing", () => {
  test("absent file is the documented defaults", () => {
    const config = parseFactoryConfig("")
    expect(config.baseBranch).toBe("develop")
    expect(config.landStrategy).toBe("squash")
    expect(config.concurrency).toBe(1)
    expect(config.taskGrain).toBe("intern")
    expect(config.gateIterations).toBe(5)
    expect(config.reviewerIterations).toBe(3)
    expect(config.agentRetries).toBe(3)
    expect(config.agentRetryBackoffMs).toBe(500)
    expect(config.planCriticIterations).toBe(3)
    expect(config.integrationReviewIterations).toBe(3)
    expect(config.gates).toEqual([{ name: "true", command: "true" }])
  })

  test("full config parses", () => {
    const config = parseFactoryConfig(`
base_branch = "main"
land_strategy = "merge"
concurrency = 4
task_grain = "coarse"

[caps]
gate_iterations = 2
reviewer_iterations = 1

[[gates]]
name = "unit"
command = "cargo test --workspace"

[[gates]]
name = "clippy"
command = "cargo clippy"
`)
    expect(config.baseBranch).toBe("main")
    expect(config.landStrategy).toBe("merge")
    expect(config.concurrency).toBe(4)
    expect(config.taskGrain).toBe("coarse")
    expect(config.gateIterations).toBe(2)
    expect(config.reviewerIterations).toBe(1)
    expect(config.gates).toHaveLength(2)
    expect(config.gates[0]).toEqual({ name: "unit", command: "cargo test --workspace" })
  })

  test("fails closed on unknown keys", () => {
    expect(() => parseFactoryConfig("unknown_key = 1")).toThrow(/unknown key/)
    expect(() => parseFactoryConfig("[caps]\nnope = 1")).toThrow(/unknown caps key/)
  })

  test("fails closed on invalid values", () => {
    expect(() => parseFactoryConfig("concurrency = 0")).toThrow(/concurrency/)
    expect(() => parseFactoryConfig("concurrency = -1")).toThrow(/concurrency/)
    expect(() => parseFactoryConfig("land_strategy = \"rebase\"")).toThrow(/land_strategy/)
    expect(() => parseFactoryConfig("task_grain = \"tiny\"")).toThrow(/task_grain/)
    expect(() => parseFactoryConfig("base_branch = \"\"")).toThrow(/base_branch/)
    expect(() => parseFactoryConfig("[caps]\ngate_iterations = 0")).toThrow(/gate_iterations/)
    expect(() => parseFactoryConfig("[caps]\nreviewer_iterations = 0")).toThrow(/reviewer_iterations/)
    expect(() => parseFactoryConfig("[caps]\nagent_retry_backoff_ms = 0")).toThrow(/agent_retry_backoff_ms/)
  })

  test("fails closed on bad gates", () => {
    expect(() => parseFactoryConfig("gates = []")).toThrow(/gates/)
    expect(() => parseFactoryConfig("[[gates]]\ncommand = \"true\"")).toThrow(/non-empty name/)
    expect(() => parseFactoryConfig("[[gates]]\nname = \"a\"")).toThrow(/non-empty command/)
    expect(() => parseFactoryConfig("[[gates]]\nname = \"\"\ncommand = \"true\"")).toThrow(/non-empty name/)
  })

  test("fails closed on invalid TOML", () => {
    expect(() => parseFactoryConfig("not [ valid toml")).toThrow(/not valid TOML/)
  })

  test("parses per-role models", () => {
    const config = parseFactoryConfig(`
[models]
developer = "anthropic/claude-haiku-5.5"
reviewer = "ollama-cloud/glm-5.3"
architect = "anthropic/claude-haiku-5.5#high"
`)
    expect(config.models.developer).toBe("anthropic/claude-haiku-5.5")
    expect(config.models.reviewer).toBe("ollama-cloud/glm-5.3")
    expect(config.models.architect).toBe("anthropic/claude-haiku-5.5#high")
    expect(parseFactoryConfig("").models).toEqual({})
  })

  test("models fail closed on bad keys and shapes", () => {
    expect(() => parseFactoryConfig("[models]\nnope = \"a/b\"")).toThrow(/unknown models key/)
    expect(() => parseFactoryConfig("[models]\ndeveloper = \"nonsense\"")).toThrow(/provider\/model/)
    expect(() => parseFactoryConfig("[models]\ndeveloper = 5")).toThrow(/provider\/model/)
    expect(() => parseFactoryConfig("[models]\ndeveloper = \"a/b\"\nreviewer = \"c/d\"\narchitect = \"e/f#high\"")).not.toThrow()
  })
})