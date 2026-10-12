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
    expect(config.models).toEqual({})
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

  test("ignores unknown keys — obsolete keys survive schema changes", () => {
    const config = parseFactoryConfig("obsolete_key = 1\nconcurrency = 3")
    expect(config.concurrency).toBe(3)
    const caps = parseFactoryConfig("[caps]\nnope = 1\ngate_iterations = 2")
    expect(caps.gateIterations).toBe(2)
    expect(caps.reviewerIterations).toBe(3)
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

  test("[models] configures the per-role subagent models when opted in with spawn = true", () => {
    const config = parseFactoryConfig(`
[models]
spawn = true
developer = "ollama-cloud/deepseek-v4.1-flash#high"
reviewer = "ollama-cloud/deepseek-v4.1-flash#high"
architect = "ollama-cloud/glm-5.3-flash#max"
`)
    expect(config.models.spawn).toBe(true)
    expect(config.models.developer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
    expect(config.models.reviewer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
    expect(config.models.architect).toBe("ollama-cloud/glm-5.3-flash#max")
  })

  test("[models] is optional — no roles means no subagent sessions, no spawn needed", () => {
    expect(parseFactoryConfig("").models).toEqual({})
    expect(parseFactoryConfig("[models]\nspawn = false\n").models).toEqual({ spawn: false })
  })

  test("[models] roles refuse to load without the explicit spawn = true opt-in", () => {
    expect(() => parseFactoryConfig('[models]\nreviewer = "test/rev"\n')).toThrow(/require spawn = true/)
    expect(() =>
      parseFactoryConfig(`
[models]
developer = "ollama-cloud/deepseek-v4.1-flash#high"
reviewer = "ollama-cloud/deepseek-v4.1-flash#high"
architect = "ollama-cloud/glm-5.3-flash#max"
`),
    ).toThrow(/require spawn = true/)
  })

  test("[models] fails closed on bad values, ignores unknown roles", () => {
    expect(() => parseFactoryConfig("models = 5")).toThrow(/models must be a table/)
    expect(() => parseFactoryConfig('[models]\ndeveloper = "no-slash"')).toThrow(/models\.developer/)
    expect(() => parseFactoryConfig('[models]\ndeveloper = 5')).toThrow(/models\.developer/)
    expect(parseFactoryConfig('[models]\nplanner = "test/p"').models).toEqual({ spawn: false })
  })
})