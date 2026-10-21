import { mkdir, readFile, realpath, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parse } from "smol-toml"
import { errorMessage } from "./errorMessage.ts"
import { writeFileAtomic } from "./fsPath.ts"
import { LOCAL_FACTORY_SETTINGS } from "./git.ts"
import { modelReferencePattern } from "./patterns.ts"
import { isPlainRecord } from "./record.ts"
import { MAX_GATE_TIMEOUT_MS } from "./runShell.ts"
import { type FactoryConfig, LAND_STRATEGIES, type LandStrategy } from "./types.ts"

/** Invalid TOML or a known setting that violates the factory configuration contract. */
class ConfigError extends Error {}

export type { LandStrategy }
export { LAND_STRATEGIES }

/** Refusal text naming every accepted `land_strategy`, shared by parsing and editing. */
export const LAND_STRATEGY_REQUIREMENT = `land_strategy must be ${LAND_STRATEGIES.map((s) => `'${s}'`).join(" or ")}`

/** Whether `value` names an accepted land strategy (exact members only, never inherited names). */
export function isLandStrategy(value: unknown): value is LandStrategy {
  return typeof value === "string" && (LAND_STRATEGIES as readonly string[]).includes(value)
}

/** Whether `value` is an integer of at least 1 that a JavaScript number represents exactly. */
export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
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
export async function readFactoryConfig(root: string): Promise<{ text: string; exists: boolean }> {
  try {
    return { text: await readFile(factoryConfigPath(root), "utf8"), exists: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return { text: "", exists: false }
  }
}

/** Only a missing config uses defaults; unreadable files must never be treated as empty. */
export async function readFactoryConfigText(root: string): Promise<string> {
  return (await readFactoryConfig(root)).text
}

/**
 * Read and parse the local factory settings; only a missing file uses defaults.
 * @throws {Error} A read failure other than a missing file, or invalid settings.
 */
export async function loadFactoryConfig(root: string): Promise<FactoryConfig> {
  return parseFactoryConfig(await readFactoryConfigText(root))
}

/** The local factory settings file every reader and editor uses. */
export function factoryConfigPath(root: string): string {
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
export async function writeFactoryConfigText(root: string, text: string): Promise<void> {
  const path = factoryConfigPath(root)
  await mkdir(dirname(path), { recursive: true })
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return path
  })
  const mode = await stat(target).then(
    (info): number | undefined => info.mode % PERMISSION_MODULUS,
    (error: NodeJS.ErrnoException): undefined => {
      if (error.code !== "ENOENT") throw error
    },
  )
  // An existing file keeps its exact permissions; a new one gets the default creation mode.
  await writeFileAtomic(target, text.endsWith("\n") ? text : `${text}\n`, { mode })
}

type CapSetting =
  | "developerRetries"
  | "agentRetries"
  | "agentRetryBackoffMs"
  | "planCriticIterations"
  | "integrationReviewIterations"

/** Each `[caps]` TOML key paired with the positive-integer config setting it overrides. */
const CAP_KEYS: ReadonlyArray<readonly [tomlKey: string, setting: CapSetting]> = [
  ["developer_retries", "developerRetries"],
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
export const MODEL_ROLES = ["architect", "developer", "orchestrator", "reviewer"] as const

/** One factory role whose model override can be configured independently. */
export type ModelRole = (typeof MODEL_ROLES)[number]

/**
 * Parse `.makina/factory.toml` text into a validated config. Unknown keys —
 * obsolete keys left over from an older schema — are ignored so existing
 * config files survive schema changes; known keys fail closed.
 */
export function parseFactoryConfig(text: string): FactoryConfig {
  const raw = parseToml(text)
  const config = initialConfig()
  applyBasicSettings(raw, config)
  applyCaps(raw.caps, config)
  applyGates(raw.gates, config)
  applyModels(raw.models, config)
  return config
}

/** Base branch the factory lands on by default and `/makina-init` prepares. */
export const DEFAULT_BASE_BRANCH = "develop"

function initialConfig(): FactoryConfig {
  return {
    baseBranch: DEFAULT_BASE_BRANCH,
    landStrategy: "squash",
    concurrency: 1,
    developerRetries: 3,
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
    throw new ConfigError(`factory.toml is not valid TOML: ${errorMessage(error)}`, {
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
export function baseBranchProblem(value: unknown): string | undefined {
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
    throw new ConfigError(`factory.toml: ${problem}`)
  }
  config.baseBranch = value as string
}

function applyLandStrategy(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isLandStrategy(value)) {
    throw new ConfigError(`factory.toml: ${LAND_STRATEGY_REQUIREMENT}`)
  }
  config.landStrategy = value
}

function applyConcurrency(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!isPositiveSafeInteger(value)) {
    throw new ConfigError("factory.toml: concurrency must be an integer >= 1")
  }
  config.concurrency = value
}

/**
 * `task_grain` is an authoring concern this plugin does not enforce; it is
 * accepted for compatibility and still validated so a typo fails closed.
 */
function validateTaskGrain(value: unknown): void {
  if (value !== undefined && value !== "intern" && value !== "standard" && value !== "coarse") {
    throw new ConfigError("factory.toml: task_grain must be 'intern', 'standard', or 'coarse'")
  }
}

function applyCaps(caps: unknown, config: FactoryConfig): void {
  if (caps === undefined) {
    return
  }
  if (!isPlainRecord(caps)) {
    throw new ConfigError("factory.toml: caps must be a table")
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
    throw new ConfigError(`factory.toml: caps.${tomlKey} must be an integer >= 1`)
  }
  return cap
}

/** Validate a shell gate before binding it to host-owned execution. */
export function parseGate(
  gate: unknown,
  index: number,
  where = "factory.toml: gates",
): FactoryConfig["gates"][number] {
  if (!isPlainRecord(gate)) {
    throw new ConfigError(`${where}[${index}] must be a table`)
  }
  const { name, command, timeout_ms: timeoutMs, scope, inputs } = gate
  if (typeof name !== "string" || name.trim() === "") {
    throw new ConfigError(`${where}[${index}] needs a non-empty name`)
  }
  if (typeof command !== "string" || command.trim() === "") {
    throw new ConfigError(`${where}[${index}] needs a non-empty command`)
  }
  // A shell command cannot carry a NUL byte: the spawn would settle it as exit 127
  // at gate time, so the malformed gate is refused when the config loads instead.
  if (command.includes("\0")) {
    throw new ConfigError(`${where}[${index}] (${name}) command must not contain a NUL byte`)
  }
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_GATE_TIMEOUT_MS)
  ) {
    throw new ConfigError(
      `${where}[${index}].timeout_ms must be an integer from 1 to ${MAX_GATE_TIMEOUT_MS}`,
    )
  }
  validateGateScope(scope, index, where)
  if (inputs !== undefined && !validGateInputs(inputs)) {
    throw new ConfigError(
      `${where}[${index}].inputs must be non-empty repo-relative globs without parent traversal`,
    )
  }
  return {
    name,
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(scope === undefined ? {} : { scope }),
    ...(inputs === undefined ? {} : { inputs: inputs as string[] }),
  }
}

function validateGateScope(
  scope: unknown,
  index: number,
  where: string,
): asserts scope is "task" | "integration" | undefined {
  if (scope !== undefined && scope !== "task" && scope !== "integration") {
    throw new ConfigError(`${where}[${index}].scope must be task or integration`)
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
    throw new ConfigError("factory.toml: [[gates]] must be a non-empty array")
  }
  config.gates = value.map((gate, index) => parseGate(gate, index))
  if (new Set(config.gates.map((gate) => gate.name)).size !== config.gates.length) {
    throw new ConfigError("factory.toml: gates must have unique names")
  }
}

function applyModels(models: unknown, config: FactoryConfig): void {
  if (models === undefined) {
    return
  }
  if (!isPlainRecord(models)) {
    throw new ConfigError("factory.toml: models must be a table")
  }
  // Legacy key: validated so a malformed value still fails closed, but implementation
  // roles always delegate, so its value is not retained.
  const spawn = models.spawn
  if (spawn !== undefined && typeof spawn !== "boolean") {
    throw new ConfigError("factory.toml: models.spawn must be a boolean")
  }
  for (const role of MODEL_ROLES) {
    const model = models[role]
    if (model === undefined) {
      continue
    }
    if (typeof model !== "string" || !modelReferencePattern.test(model)) {
      throw new ConfigError(
        `factory.toml: models.${role} must be a 'provider/model' id (optional '#variant')`,
      )
    }
    config.models[role] = model
  }
}
