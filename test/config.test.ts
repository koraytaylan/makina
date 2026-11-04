import { expect, test } from "bun:test"
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  factoryConfigPath,
  loadFactoryConfig,
  PERMISSION_MODULUS,
  parseFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "../src/config.ts"
import {
  isLandStrategy,
  LAND_STRATEGY_REQUIREMENT,
  setHostConcurrencyCeiling,
} from "../src/configBasic.ts"
import { parseGate } from "../src/configGates.ts"
import { GATE_TIMEOUT_RULE } from "../src/runShell.ts"
import { DEFAULT_BASE_BRANCH, LAND_STRATEGIES } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-config-")

const backoffCapRefusal = /caps\.agent_retry_backoff_ms must be an integer >= 1/u
const emptyBaseBranchRefusal = /base_branch must not be empty/u
const concurrencyRefusal = /concurrency must be an integer >= 1/u
const gateIterationsCapRefusal = /caps\.gate_iterations must be an integer >= 1/u
const emptyGatesRefusal = /\[\[gates\]\] must be a non-empty array/u
const landStrategyRefusal = /land_strategy must be 'squash' or 'merge'/u
const modelsTableRefusal = /models must be a table/u
/** One character past the longest model reference a [models] entry may hold. */
const OVER_LONG_MODEL_LENGTH = 97
const developerModelRefusal =
  /models\.developer must be a model reference of 1 to 96 printable characters/u
const gateCommandRefusal = /needs a non-empty command/u
const gateNameRefusal = /needs a non-empty name/u
const gateTableRefusal = /^factory\.toml: gates\[0\] must be a table$/u
const gateNulRefusal = /gates\[0\] \(proof\) command must not contain a NUL byte/u
const invalidTomlRefusal = /is not valid TOML/u
const reviewerIterationsCapRefusal = /caps\.reviewer_iterations must be an integer >= 1/u
const taskGrainRefusal = /task_grain must be 'intern', 'standard', or 'coarse'/u

const EXPECTED_DEFAULT_AGENT_RETRIES = 3
const EXPECTED_DEFAULT_DEVELOPER_RETRIES = 3
const EXPECTED_DEFAULT_GATE_CORRECTIONS = 3
const EXPECTED_DEFAULT_BACKOFF_MS = 500
const EXPECTED_DEFAULT_PLAN_CRITIC_ITERATIONS = 3
const EXPECTED_DEFAULT_INTEGRATION_ITERATIONS = 3
const EXPECTED_PARSED_CONCURRENCY = 4
const EXPECTED_ALTERNATE_CONCURRENCY = 3
const EXPECTED_GATE_TIMEOUT_MS = 3_600_000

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
  expect(() => parseFactoryConfig("[caps]\ngate_corrections = 0")).toThrow(
    "caps.gate_corrections must be an integer >= 1",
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

test("fails closed on bad gates", () => {
  expect(() => parseFactoryConfig("gates = []")).toThrow(emptyGatesRefusal)
  expect(() => parseFactoryConfig("[[gates]]")).toThrow(gateNameRefusal)
  expect(() => parseFactoryConfig('[[gates]]\nname = "a"')).toThrow(gateCommandRefusal)
  expect(() => parseFactoryConfig('[[gates]]\nname = ""\ncommand = "true"')).toThrow(
    gateNameRefusal,
  )
})

test("refuses a gate command carrying a NUL byte at load time, naming the gate", () => {
  expect(() =>
    parseFactoryConfig('[[gates]]\nname = "proof"\ncommand = "bun test\\u0000--bail"'),
  ).toThrow(gateNulRefusal)
  expect(() => parseGate({ name: "proof", command: "true\0" }, 0)).toThrow(gateNulRefusal)
})

test("gate deadlines use explicit positive millisecond values", () => {
  const configured = '[[gates]]\nname = "proof"\ncommand = "true"\ntimeout_ms = '
  expect(parseFactoryConfig(`${configured}3600000`).gates[0]?.timeoutMs).toBe(
    EXPECTED_GATE_TIMEOUT_MS,
  )
  for (const invalid of ["0", "-1", "1.5", '"100"', "2147483648"]) {
    expect(() => parseFactoryConfig(`${configured}${invalid}`)).toThrow(
      `gates[0].timeout_ms ${GATE_TIMEOUT_RULE}`,
    )
  }
})

test("gate scopes and complete input closures are validated without guessing heavyweight commands", () => {
  const gate = '[[gates]]\nname = "focused"\ncommand = "true"\n'
  expect(
    parseFactoryConfig(`${gate}scope = "task"\ninputs = ["src/**", "package.json"]`).gates[0],
  ).toEqual({
    name: "focused",
    command: "true",
    scope: "task",
    inputs: ["src/**", "package.json"],
  })
  expect(parseFactoryConfig(`${gate}scope = "integration"`).gates[0]?.scope).toBe("integration")
  for (const invalid of ['"all"', "false", "1"]) {
    expect(() => parseFactoryConfig(`${gate}scope = ${invalid}`)).toThrow("scope")
  }
  for (const invalid of [
    "[]",
    '[""]',
    '["../escape"]',
    '["{src/**,../escape}"]',
    '["/absolute"]',
    '["!src/**"]',
    "[1]",
    '"src/**"',
  ]) {
    expect(() => parseFactoryConfig(`${gate}inputs = ${invalid}`)).toThrow("inputs")
  }
  expect(() => parseFactoryConfig(`${gate}\n${gate}`)).toThrow("unique names")
})

test("fails closed on invalid TOML", () => {
  expect(() => parseFactoryConfig("not [ valid toml")).toThrow(invalidTomlRefusal)
})

test("an invalid TOML refusal keeps the parser error as its cause without a name prefix", () => {
  let thrown: unknown
  try {
    parseFactoryConfig("not [ valid toml")
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(Error)
  const { message, cause } = thrown as Error
  expect(cause).toBeInstanceOf(Error)
  expect(message).toBe(`factory.toml is not valid TOML: ${(cause as Error).message}`)
})

test("[models] configures the per-role subagent models alongside the legacy spawn key", () => {
  const config = parseFactoryConfig(`
[models]
spawn = true
orchestrator = "ollama-cloud/glm-5.3-flash#max"
developer = "ollama-cloud/deepseek-v4.1-flash#high"
reviewer = "ollama-cloud/deepseek-v4.1-flash#high"
architect = "ollama-cloud/glm-5.3-flash#max"
`)
  expect(config.models).toEqual({
    orchestrator: "ollama-cloud/glm-5.3-flash#max",
    developer: "ollama-cloud/deepseek-v4.1-flash#high",
    reviewer: "ollama-cloud/deepseek-v4.1-flash#high",
    architect: "ollama-cloud/glm-5.3-flash#max",
  })
  expect(config.models.orchestrator).toBe("ollama-cloud/glm-5.3-flash#max")
  expect(config.models.developer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
  expect(config.models.reviewer).toBe("ollama-cloud/deepseek-v4.1-flash#high")
  expect(config.models.architect).toBe("ollama-cloud/glm-5.3-flash#max")
})

test("[models] is optional and the legacy spawn key is accepted without being retained", () => {
  expect(parseFactoryConfig("").models).toEqual({})
  expect(parseFactoryConfig(`[models]\nspawn = ${String(false)}\n`).models).toEqual({})
  expect(parseFactoryConfig(`[models]\nspawn = ${String(true)}\n`).models).toEqual({})
})

test("[models] still fails closed on a malformed legacy spawn value", () => {
  expect(() => parseFactoryConfig(`[models]\nspawn = ${JSON.stringify("yes")}\n`)).toThrow(
    "factory.toml: models.spawn must be a boolean",
  )
})

test("[models] role overrides do not require a separate spawn opt-in", () => {
  expect(parseFactoryConfig('[models]\nreviewer = "test/rev"\n').models.reviewer).toBe("test/rev")
  expect(
    parseFactoryConfig(`[models]\nspawn = ${String(false)}\ndeveloper = "test/dev"\n`).models
      .developer,
  ).toBe("test/dev")
})

test("[models] fails closed on bad values, ignores unknown roles", () => {
  expect(() => parseFactoryConfig("models = 5")).toThrow(modelsTableRefusal)
  expect(() => parseFactoryConfig('[models]\ndeveloper = "has space"')).toThrow(
    developerModelRefusal,
  )
  const overLongModel = "a".repeat(OVER_LONG_MODEL_LENGTH)
  expect(() => parseFactoryConfig(`[models]\ndeveloper = "${overLongModel}"`)).toThrow(
    developerModelRefusal,
  )
  expect(() => parseFactoryConfig("[models]\ndeveloper = 5")).toThrow(developerModelRefusal)
  expect(parseFactoryConfig('[models]\nplanner = "test/p"').models).toEqual({})
})

test("[models] accepts both hosts' reference shapes, which the host grammar checks at use", () => {
  expect(parseFactoryConfig('[models]\ndeveloper = "sonnet#high"').models.developer).toBe(
    "sonnet#high",
  )
  expect(parseFactoryConfig('[models]\ndeveloper = "test/dev#fast"').models.developer).toBe(
    "test/dev#fast",
  )
})

test("namespaced model ids are accepted without truncation", () => {
  expect(
    parseFactoryConfig(`[models]
spawn = true
reviewer = "openrouter/meta-llama/llama-4"
`).models.reviewer,
  ).toBe("openrouter/meta-llama/llama-4")
})

test("model ids keep tag characters such as ':' and '~'", () => {
  expect(
    parseFactoryConfig(`[models]
architect = "ollama-cloud/deepseek-v4.1-flash:1017#max"
`).models.architect,
  ).toBe("ollama-cloud/deepseek-v4.1-flash:1017#max")
  expect(parseFactoryConfig('[models]\ndeveloper = "local/qwen3.5:397b"').models.developer).toBe(
    "local/qwen3.5:397b",
  )
})

/** A private permission mode distinct from any default creation mode. */
const PRIVATE_CONFIG_MODE = 0o600

/** Run `body` in a fresh directory that is removed afterwards. */
async function inTemporaryRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await scratch()
  await body(root)
}

test("writing factory settings creates the directory and ends the text with one newline", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, 'base_branch = "main"')
    expect(await readFactoryConfigText(root)).toBe('base_branch = "main"\n')
    await writeFactoryConfigText(root, "concurrency = 2\n")
    expect(await readFile(factoryConfigPath(root), "utf8")).toBe("concurrency = 2\n")
    expect(await readdir(join(root, ".makina"))).toEqual(["factory.toml"])
  })
})

test("replacing factory settings keeps the existing permission mode", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, "concurrency = 1\n")
    await chmod(factoryConfigPath(root), PRIVATE_CONFIG_MODE)
    await writeFactoryConfigText(root, "concurrency = 3\n")
    const info = await stat(factoryConfigPath(root))
    expect(info.mode % PERMISSION_MODULUS).toBe(PRIVATE_CONFIG_MODE)
    expect(await readFactoryConfigText(root)).toBe("concurrency = 3\n")
  })
})

test("a symlinked settings file is replaced at its real target, keeping the link", async () => {
  await inTemporaryRoot(async (root) => {
    const target = join(root, "shared.toml")
    await writeFile(target, "concurrency = 1\n")
    await writeFactoryConfigText(root, "concurrency = 1\n")
    await rm(factoryConfigPath(root))
    await symlink(target, factoryConfigPath(root))
    await writeFactoryConfigText(root, "concurrency = 4")
    expect(await readFile(target, "utf8")).toBe("concurrency = 4\n")
    expect(await readFactoryConfigText(root)).toBe("concurrency = 4\n")
    expect((await readdir(root)).sort()).toEqual([".makina", "shared.toml"])
  })
})

/** A non-default concurrency that proves the file, not the defaults, was parsed. */
const CUSTOM_CONCURRENCY = 3

test("loading factory settings defaults only a missing file and fails closed otherwise", async () => {
  await inTemporaryRoot(async (root) => {
    expect(await loadFactoryConfig(root)).toEqual(parseFactoryConfig(""))
    await writeFactoryConfigText(root, `concurrency = ${CUSTOM_CONCURRENCY}`)
    expect((await loadFactoryConfig(root)).concurrency).toBe(CUSTOM_CONCURRENCY)
    await writeFactoryConfigText(root, "concurrency = 0")
    await expect(loadFactoryConfig(root)).rejects.toThrow("concurrency")
    // An unreadable settings path is never treated as an empty file.
    await rm(factoryConfigPath(root))
    await mkdir(factoryConfigPath(root))
    await expect(loadFactoryConfig(root)).rejects.toThrow("EISDIR")
  })
})

test("an array gate is refused as a non-table, not as a nameless gate", () => {
  expect(() => parseFactoryConfig('gates = [["a", "b"]]')).toThrow(gateTableRefusal)
  expect(() => parseGate(["a", "b"], 0)).toThrow(gateTableRefusal)
  expect(() => parseGate(null, 0)).toThrow(gateTableRefusal)
  expect(() => parseGate([], 0)).toThrow(gateTableRefusal)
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
