import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import {
  isLandStrategy,
  LAND_STRATEGY_REQUIREMENT,
  setHostConcurrencyCeiling,
} from "../src/configBasic.ts"
import { DEFAULT_BASE_BRANCH, LAND_STRATEGIES } from "../src/types.ts"

const backoffCapRefusal = /caps\.agent_retry_backoff_ms must be an integer >= 1/u
const emptyBaseBranchRefusal = /base_branch must not be empty/u
const concurrencyRefusal = /concurrency must be an integer >= 1/u
const gateIterationsCapRefusal = /caps\.gate_iterations must be an integer >= 1/u
const landStrategyRefusal = /land_strategy must be 'squash' or 'merge'/u
const reviewerIterationsCapRefusal = /caps\.reviewer_iterations must be an integer >= 1/u
const taskGrainRefusal = /task_grain must be 'intern', 'standard', or 'coarse'/u

const EXPECTED_DEFAULT_AGENT_RETRIES = 3
const EXPECTED_DEFAULT_DEVELOPER_RETRIES = 3
const EXPECTED_DEFAULT_GATE_CORRECTIONS = 3
const EXPECTED_DEFAULT_DEVELOPER_STEPS = 100
const EXPECTED_DEFAULT_BACKOFF_MS = 500
const EXPECTED_DEFAULT_PLAN_CRITIC_ITERATIONS = 3
const EXPECTED_DEFAULT_INTEGRATION_ITERATIONS = 3
const EXPECTED_DEFAULT_TASK_AMENDMENTS = 3
const EXPECTED_DEFAULT_GATE_CONFIRM_SECONDS = 60
const EXPECTED_DEFAULT_PLAN_GATE_SECONDS = 120
const CONFIGURED_GATE_CONFIRM_SECONDS = 5
const EXPECTED_PARSED_CONCURRENCY = 4
const EXPECTED_ALTERNATE_CONCURRENCY = 3

test("absent file is the documented defaults", () => {
  const config = parseFactoryConfig("")
  expect(config.baseBranch).toBe("develop")
  // /makina-init prepares this same shared default branch.
  expect(DEFAULT_BASE_BRANCH).toBe("develop")
  expect(config.landStrategy).toBe("squash")
  expect(config.concurrency).toBe(1)
  expect(config.agentRetries).toBe(EXPECTED_DEFAULT_AGENT_RETRIES)
  expect(config.developerRetries).toBe(EXPECTED_DEFAULT_DEVELOPER_RETRIES)
  expect(config.agentRetryBackoffMs).toBe(EXPECTED_DEFAULT_BACKOFF_MS)
  expect(config.planCriticIterations).toBe(EXPECTED_DEFAULT_PLAN_CRITIC_ITERATIONS)
  expect(config.integrationReviewIterations).toBe(EXPECTED_DEFAULT_INTEGRATION_ITERATIONS)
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
developer_retries = 2

[[gates]]
name = "unit"
command = "cargo test --workspace"

[[gates]]
name = "clippy"
command = "cargo clippy"
`)
  expect(config.baseBranch).toBe("main")
  expect(config.landStrategy).toBe("merge")
  expect(config.concurrency).toBe(EXPECTED_PARSED_CONCURRENCY)
  expect(config.developerRetries).toBe(2)
  expect(config.gates).toHaveLength(2)
  expect(config.gates[0]).toEqual({
    name: "unit",
    command: "cargo test --workspace",
  })
})

test("gate corrections default to three and accept only positive integers", () => {
  expect(parseFactoryConfig("").gateCorrections).toBe(EXPECTED_DEFAULT_GATE_CORRECTIONS)
  expect(parseFactoryConfig("[caps]\ngate_corrections = 1").gateCorrections).toBe(1)
  expect(parseFactoryConfig("").taskAmendments).toBe(EXPECTED_DEFAULT_TASK_AMENDMENTS)
  expect(parseFactoryConfig("[caps]\ntask_amendments = 1").taskAmendments).toBe(1)
  expect(() => parseFactoryConfig("[caps]\ntask_amendments = 0")).toThrow(
    "caps.task_amendments must be an integer >= 1",
  )
  expect(parseFactoryConfig("").planGateSeconds).toBe(EXPECTED_DEFAULT_PLAN_GATE_SECONDS)
  expect(parseFactoryConfig("[caps]\nplan_gate_seconds = 0").planGateSeconds).toBe(0)
  expect(() => parseFactoryConfig("[caps]\nplan_gate_seconds = -1")).toThrow(
    "caps.plan_gate_seconds must be an integer >= 0",
  )
  expect(parseFactoryConfig("").gateConfirmSeconds).toBe(EXPECTED_DEFAULT_GATE_CONFIRM_SECONDS)
  expect(parseFactoryConfig("[caps]\ngate_confirm_seconds = 5").gateConfirmSeconds).toBe(
    CONFIGURED_GATE_CONFIRM_SECONDS,
  )
  expect(() => parseFactoryConfig("[caps]\ngate_corrections = 0")).toThrow(
    "caps.gate_corrections must be an integer >= 1",
  )
})

test("developer steps default to one hundred and accept only positive integers", () => {
  const withSteps = (steps: number) => ["[caps]", `developer_steps = ${steps}`].join("\n")
  expect(parseFactoryConfig("").developerSteps).toBe(EXPECTED_DEFAULT_DEVELOPER_STEPS)
  expect(parseFactoryConfig(withSteps(1)).developerSteps).toBe(1)
  expect(() => parseFactoryConfig(withSteps(0))).toThrow(
    "caps.developer_steps must be an integer >= 1",
  )
})

test("ignores unknown keys — obsolete keys survive schema changes", () => {
  const config = parseFactoryConfig("obsolete_key = 1\nconcurrency = 3")
  expect(config.concurrency).toBe(EXPECTED_ALTERNATE_CONCURRENCY)
  const caps = parseFactoryConfig("[caps]\nnope = 1\ngate_iterations = 2")
  expect(caps.developerRetries).toBe(EXPECTED_DEFAULT_DEVELOPER_RETRIES)
})

test("legacy task_grain and iteration caps parse without being retained", () => {
  const legacy = parseFactoryConfig(
    'task_grain = "standard"\n[caps]\ngate_iterations = 7\nreviewer_iterations = 2\n',
  )
  expect(legacy).toEqual(parseFactoryConfig(""))
  expect(Object.keys(legacy)).not.toContain("taskGrain")
  expect(Object.keys(legacy)).not.toContain("gateIterations")
  expect(Object.keys(legacy)).not.toContain("reviewerIterations")
})

test("the land strategy guard accepts exactly the documented values", () => {
  expect(LAND_STRATEGIES).toEqual(["squash", "merge"])
  expect(Object.isFrozen(LAND_STRATEGIES)).toBe(true)
  for (const strategy of LAND_STRATEGIES) {
    expect(isLandStrategy(strategy)).toBe(true)
  }
  expect(LAND_STRATEGY_REQUIREMENT).toBe("land_strategy must be 'squash' or 'merge'")
  // Inherited object keys and near misses are not strategies.
  for (const value of ["constructor", "toString", "__proto__", "Squash", "", 1, null, undefined]) {
    expect(isLandStrategy(value)).toBe(false)
  }
  // An inherited key is refused by the parser too, with the unchanged message.
  expect(() => parseFactoryConfig('land_strategy = "constructor"')).toThrow(landStrategyRefusal)
  expect(parseFactoryConfig('land_strategy = "merge"').landStrategy).toBe("merge")
  expect(parseFactoryConfig("").landStrategy).toBe("squash")
})

test("fails closed on invalid values", () => {
  expect(() => parseFactoryConfig("concurrency = 0")).toThrow(concurrencyRefusal)
  expect(() => parseFactoryConfig("concurrency = -1")).toThrow(concurrencyRefusal)
  expect(() => parseFactoryConfig('land_strategy = "rebase"')).toThrow(landStrategyRefusal)
  expect(() => parseFactoryConfig('task_grain = "tiny"')).toThrow(taskGrainRefusal)
  expect(() => parseFactoryConfig('base_branch = ""')).toThrow(emptyBaseBranchRefusal)
  for (const branch of [" main", "main ", " "]) {
    expect(() => parseFactoryConfig(`base_branch = "${branch}"`)).toThrow(
      "base_branch must not have leading or trailing whitespace",
    )
  }
  for (const branch of ["dev\\u0007x", "main\\u007f", "a\\nb"]) {
    expect(() => parseFactoryConfig(`base_branch = "${branch}"`)).toThrow(
      "factory.toml: base_branch must not contain control characters",
    )
  }
  expect(() => parseFactoryConfig("base_branch = 7")).toThrow(
    "factory.toml: base_branch must be a string",
  )
  expect(() => parseFactoryConfig("[caps]\ngate_iterations = 0")).toThrow(gateIterationsCapRefusal)
  expect(() => parseFactoryConfig("[caps]\nreviewer_iterations = 0")).toThrow(
    reviewerIterationsCapRefusal,
  )
  expect(() =>
    parseFactoryConfig(`[caps]
developer_retries = 0
`),
  ).toThrow("developer_retries")
  expect(() =>
    parseFactoryConfig(`[caps]
developer_retries = "3"
`),
  ).toThrow("developer_retries")
  expect(() => parseFactoryConfig("[caps]\nagent_retry_backoff_ms = 0")).toThrow(backoffCapRefusal)
})

/** A host ceiling for the test, and one concurrency above it. */
const CEILING = 2
const OVER_CEILING = 3

test("concurrency above the running host's subagent ceiling is refused, and no ceiling imposes none", () => {
  setHostConcurrencyCeiling(CEILING)
  try {
    expect(parseFactoryConfig(`concurrency = ${CEILING}\n`).concurrency).toBe(CEILING)
    expect(() => parseFactoryConfig(`concurrency = ${OVER_CEILING}\n`)).toThrow(
      `factory.toml: concurrency ${OVER_CEILING} is above the host's ${CEILING} concurrent subagent ceiling`,
    )
  } finally {
    setHostConcurrencyCeiling(undefined)
  }
  expect(parseFactoryConfig(`concurrency = ${OVER_CEILING}\n`).concurrency).toBe(OVER_CEILING)
})
