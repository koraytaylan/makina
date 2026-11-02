import { mkdir, readFile, realpath, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parse } from "smol-toml"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing, writeFileAtomic } from "./fsPath.ts"
import { LOCAL_FACTORY_SETTINGS } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { GATE_TIMEOUT_RULE, isGateTimeout } from "./runShell.ts"
import { type FactoryConfig, LAND_STRATEGIES, type LandStrategy } from "./types.ts"

/** Refusal text naming every accepted `land_strategy`, shared by parsing and editing. */
const LAND_STRATEGY_REQUIREMENT = `land_strategy must be ${LAND_STRATEGIES.map((s) => `'${s}'`).join(" or ")}`

/** Whether `value` names an accepted land strategy (exact members only, never inherited names). */
function isLandStrategy(value: unknown): value is LandStrategy {
  return typeof value === "string" && (LAND_STRATEGIES as readonly string[]).includes(value)
}

/**
 * One past the largest permission value (including setuid/setgid/sticky): the
 * remainder of a stat mode by it is the permission part preserved on replace.
 */
const PERMISSION_MODULUS = 0o1_0000

/**
 * Read the local factory settings and whether the file exists, so a present
 * empty file is never mistaken for a missing one. Only a missing config reads
 * as empty text with `exists: false`.
 * @throws {Error} Any read failure other than a missing file; an unreadable
 *   file is never treated as empty.
 */
async function readFactoryConfig(root: string): Promise<{ text: string; exists: boolean }> {
  const text = await unlessMissing(readFile(factoryConfigPath(root), "utf8"))
  if (text === undefined) {
    return { text: "", exists: false }
  }
  return { text, exists: true }
}

/** Only a missing config uses defaults; unreadable files must never be treated as empty. */
async function readFactoryConfigText(root: string): Promise<string> {
  return (await readFactoryConfig(root)).text
}

/**
 * Read and parse the local factory settings; only a missing file uses defaults.
 * @throws {Error} A read failure other than a missing file, or invalid settings.
 */
async function loadFactoryConfig(root: string): Promise<FactoryConfig> {
  return parseFactoryConfig(await readFactoryConfigText(root))
}

/** The local factory settings file every reader and editor uses. */
function factoryConfigPath(root: string): string {
  return join(root, LOCAL_FACTORY_SETTINGS)
}

/**
 * Replace the factory settings with `text`, terminated by exactly one trailing
 * newline when it lacks one. The file is written to a unique sibling and renamed
 * over the target (through a symlinked settings file to its real target), so a
 * crash or a concurrent reader never observes a torn or truncated file, and an
 * existing file keeps its permission mode. Atomic replacement does not serialize
 * concurrent read-modify-write editors: the last rename wins.
 * @throws {Error} When the directory, temporary file or rename fails.
 */
async function writeFactoryConfigText(root: string, text: string): Promise<void> {
  const path = factoryConfigPath(root)
  await mkdir(dirname(path), { recursive: true })
  const target = await unlessMissing(realpath(path), path)
  const mode = await unlessMissing(stat(target).then((info) => info.mode % PERMISSION_MODULUS))
  // An existing file keeps its exact permissions; a new one gets the default creation mode.
  let choice: string
  if (text.endsWith("\n")) {
    choice = text
  } else {
    choice = `${text}\n`
  }
  await writeFileAtomic(target, choice, { mode })
}

type CapSetting =
  | "developerRetries"
  | "gateCorrections"
  | "agentRetries"
  | "agentRetryBackoffMs"
  | "planCriticIterations"
  | "integrationReviewIterations"

/** Each `[caps]` TOML key paired with the positive-integer config setting it overrides. */
const CAP_KEYS: ReadonlyArray<readonly [tomlKey: string, setting: CapSetting]> = [
  ["developer_retries", "developerRetries"],
  ["gate_corrections", "gateCorrections"],
  ["agent_retries", "agentRetries"],
  ["agent_retry_backoff_ms", "agentRetryBackoffMs"],
  ["plan_critic_iterations", "planCriticIterations"],
  ["integration_review_iterations", "integrationReviewIterations"],
]

/**
 * Legacy `[caps]` keys that existing config files may still carry. They are
 * validated like every other cap so a malformed value still fails closed, but
 * task retries now share `developer_retries`, so their values are not retained.
 */
const LEGACY_CAP_KEYS: readonly string[] = ["gate_iterations", "reviewer_iterations"]

/**
 * Roles that may carry a configured subagent model in `[models]`, in the
 * alphabetical order the TUI uses for its role model commands.
 */
const MODEL_ROLES = ["architect", "developer", "orchestrator", "reviewer"] as const

/** One factory role whose model override can be configured independently. */
type ModelRole = (typeof MODEL_ROLES)[number]

/**
 * Parse `.makina/factory.toml` text into a validated config. Unknown keys —
 * obsolete keys left over from an older schema — are ignored so existing
 * config files survive schema changes; known keys fail closed.
 */
function parseFactoryConfig(text: string): FactoryConfig {
  const raw = parseToml(text)
  const config = initialConfig()
  applyBasicSettings(raw, config)
  applyCaps(raw.caps, config)
  applyGates(raw.gates, config)
  applyModels(raw.models, config)
  return config
}

/** Base branch the factory lands on by default and `/makina-init` prepares. */
const DEFAULT_BASE_BRANCH = "develop"

function initialConfig(): FactoryConfig {
  return {
    baseBranch: DEFAULT_BASE_BRANCH,
    landStrategy: "squash",
    concurrency: 1,
    developerRetries: 3,
    gateCorrections: 3,
    agentRetries: 3,
    agentRetryBackoffMs: 500,
    planCriticIterations: 3,
    integrationReviewIterations: 3,
    gates: [{ name: "true", command: "true" }],
    models: {},
  }
}

function parseToml(text: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>
  } catch (error) {
    throw new Error(`factory.toml is not valid TOML: ${errorMessage(error)}`, {
      cause: error,
    })
  }
}

function applyBasicSettings(raw: Record<string, unknown>, config: FactoryConfig): void {
  applyBaseBranch(raw.base_branch, config)
  applyLandStrategy(raw.land_strategy, config)
  applyConcurrency(raw.concurrency, config)
  validateTaskGrain(raw.task_grain)
}

/** Matches characters no Git ref name, and so no configured base branch, can contain. */
const CONTROL_CHARACTER = /\p{Cc}/u

/**
 * Describe why a value cannot be a configured base branch, shared by the
 * parser and the settings editor so both refuse exactly the same names.
 * Git ref names cannot carry surrounding whitespace or control characters;
 * accepting either would make later branch comparisons fail with misleading
 * checkout errors.
 * @returns The refusal reason, or `undefined` when the value is acceptable.
 */
function baseBranchProblem(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return "base_branch must be a string"
  }
  if (value === "") {
    return "base_branch must not be empty"
  }
  if (CONTROL_CHARACTER.test(value)) {
    return "base_branch must not contain control characters"
  }
  if (value !== value.trim()) {
    return "base_branch must not have leading or trailing whitespace"
  }
  return undefined
}

function applyBaseBranch(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  const problem = baseBranchProblem(value)
  if (problem !== undefined) {
    throw new Error(`factory.toml: ${problem}`)
  }
  config.baseBranch = value as string
}

function applyLandStrategy(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isLandStrategy(value)) {
    throw new Error(`factory.toml: ${LAND_STRATEGY_REQUIREMENT}`)
  }
  config.landStrategy = value
}

/** The most concurrent subagents the running host allows, or undefined when it sets no ceiling. */
interface ConcurrencyCeilingRegistry {
  ceiling: number | undefined
}

const CONCURRENCY_CEILING_REGISTRY = "factoryConcurrencyCeiling"

/**
 * Sets the concurrent subagent ceiling `concurrency` may not exceed for the running host. The host
 * that runs roles as subagents (Claude Code's default is 20) sets it at load; an absent ceiling
 * imposes no limit, so a host with no such cap accepts any positive integer.
 */
function setHostConcurrencyCeiling(ceiling: number | undefined): void {
  reloadSafeRegistry<ConcurrencyCeilingRegistry>(CONCURRENCY_CEILING_REGISTRY, () => ({
    ceiling: undefined,
  })).ceiling = ceiling
}

function applyConcurrency(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isPositiveSafeInteger(value)) {
    throw new Error("factory.toml: concurrency must be an integer >= 1")
  }
  const { ceiling } = reloadSafeRegistry<ConcurrencyCeilingRegistry>(
    CONCURRENCY_CEILING_REGISTRY,
    () => ({ ceiling: undefined }),
  )
  if (ceiling !== undefined && value > ceiling) {
    throw new Error(
      `factory.toml: concurrency ${value} is above the host's ${ceiling} concurrent subagent ceiling`,
    )
  }
  config.concurrency = value
}

/**
 * `task_grain` is an authoring concern this plugin does not enforce; it is
 * accepted for compatibility and still validated so a typo fails closed.
 */
function validateTaskGrain(value: unknown): void {
  if (value !== undefined && value !== "intern" && value !== "standard" && value !== "coarse") {
    throw new Error("factory.toml: task_grain must be 'intern', 'standard', or 'coarse'")
  }
}

function applyCaps(caps: unknown, config: FactoryConfig): void {
  if (caps === undefined) {
    return
  }
  if (!isPlainRecord(caps)) {
    throw new Error("factory.toml: caps must be a table")
  }
  for (const tomlKey of LEGACY_CAP_KEYS) {
    capValue(caps, tomlKey)
  }
  for (const [tomlKey, setting] of CAP_KEYS) {
    const cap = capValue(caps, tomlKey)
    if (cap !== undefined) {
      config[setting] = cap
    }
  }
}

/** Read one optional `[caps]` entry, failing closed unless it is a positive safe integer. */
function capValue(caps: Record<string, unknown>, tomlKey: string): number | undefined {
  const cap = caps[tomlKey]
  if (cap === undefined) {
    return undefined
  }
  if (!isPositiveSafeInteger(cap)) {
    throw new Error(`factory.toml: caps.${tomlKey} must be an integer >= 1`)
  }
  return cap
}

/** Every field {@link parseGate} reads from a gate entry; any other key is ignored by it. */
const GATE_KEYS = ["name", "command", "scope", "inputs", "timeout_ms"] as const

/** Validate a shell gate before binding it to host-owned execution. */
function parseGate(
  gate: unknown,
  index: number,
  where = "factory.toml: gates",
): FactoryConfig["gates"][number] {
  if (!isPlainRecord(gate)) {
    throw new Error(`${where}[${index}] must be a table`)
  }
  const { name, command, timeout_ms: timeoutMs, scope, inputs } = gate
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${where}[${index}] needs a non-empty name`)
  }
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error(`${where}[${index}] needs a non-empty command`)
  }
  // A shell command cannot carry a NUL byte: the spawn would settle it as exit 127
  // at gate time, so the malformed gate is refused when the config loads instead.
  if (command.includes("\0")) {
    throw new Error(`${where}[${index}] (${name}) command must not contain a NUL byte`)
  }
  if (timeoutMs !== undefined && !isGateTimeout(timeoutMs)) {
    throw new Error(`${where}[${index}].timeout_ms ${GATE_TIMEOUT_RULE}`)
  }
  validateGateScope(scope, index, where)
  if (inputs !== undefined && !validGateInputs(inputs)) {
    throw new Error(
      `${where}[${index}].inputs must be non-empty repo-relative globs without parent traversal`,
    )
  }
  let choice2: Partial<{ timeoutMs: number }>
  if (timeoutMs === undefined) {
    choice2 = {}
  } else {
    choice2 = { timeoutMs }
  }
  let choice3: Partial<{ scope: "task" | "integration" }>
  if (scope === undefined) {
    choice3 = {}
  } else {
    choice3 = { scope }
  }
  let choice4: Partial<{ inputs: string[] }>
  if (inputs === undefined) {
    choice4 = {}
  } else {
    choice4 = { inputs: inputs as string[] }
  }
  return {
    name,
    command,
    ...choice2,
    ...choice3,
    ...choice4,
  }
}

function validateGateScope(
  scope: unknown,
  index: number,
  where: string,
): asserts scope is "task" | "integration" | undefined {
  if (scope !== undefined && scope !== "task" && scope !== "integration") {
    throw new Error(`${where}[${index}].scope must be task or integration`)
  }
}

const PARENT_INPUT_PATTERN = /(?:^|[/{,])\.\.(?:[/},]|$)/u

function validGateInputs(inputs: unknown): inputs is string[] {
  return (
    Array.isArray(inputs) &&
    inputs.length > 0 &&
    inputs.every(
      (input) =>
        typeof input === "string" &&
        input.trim() !== "" &&
        !input.startsWith("/") &&
        !PARENT_INPUT_PATTERN.test(input) &&
        !input.includes("\\") &&
        !input.startsWith("!"),
    )
  )
}

function applyGates(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("factory.toml: [[gates]] must be a non-empty array")
  }
  config.gates = value.map((gate, index) => parseGate(gate, index))
  if (new Set(config.gates.map((gate) => gate.name)).size !== config.gates.length) {
    throw new Error("factory.toml: gates must have unique names")
  }
}

/** Longest model reference a factory.toml [models] entry may hold. */
const MAX_CONFIGURED_MODEL_LENGTH = 96
/**
 * Shape every model reference shares, whichever host reads it: printable, unspaced text. The host
 * grammar (SessionApi.modelGrammar: provider/model#variant or model#effort) is enforced where the
 * reference is used, so an unusable reference is refused before any role starts or model is spent.
 */
const configuredModelPattern = new RegExp(`^[!-~]{1,${MAX_CONFIGURED_MODEL_LENGTH}}$`, "u")

function applyModels(models: unknown, config: FactoryConfig): void {
  if (models === undefined) {
    return
  }
  if (!isPlainRecord(models)) {
    throw new Error("factory.toml: models must be a table")
  }
  // Legacy key: validated so a malformed value still fails closed, but implementation
  // roles always delegate, so its value is not retained.
  const { spawn } = models
  if (spawn !== undefined && typeof spawn !== "boolean") {
    throw new Error("factory.toml: models.spawn must be a boolean")
  }
  for (const role of MODEL_ROLES) {
    const model = models[role]
    if (model !== undefined) {
      if (typeof model !== "string" || !configuredModelPattern.test(model)) {
        throw new Error(
          `factory.toml: models.${role} must be a model reference of 1 to ${MAX_CONFIGURED_MODEL_LENGTH} printable characters`,
        )
      }
      config.models[role] = model
    }
  }
}

export type { ModelRole }
export {
  baseBranchProblem,
  DEFAULT_BASE_BRANCH,
  factoryConfigPath,
  GATE_KEYS,
  isLandStrategy,
  LAND_STRATEGY_REQUIREMENT,
  loadFactoryConfig,
  MODEL_ROLES,
  PERMISSION_MODULUS,
  parseFactoryConfig,
  parseGate,
  readFactoryConfig,
  readFactoryConfigText,
  setHostConcurrencyCeiling,
  writeFactoryConfigText,
}
