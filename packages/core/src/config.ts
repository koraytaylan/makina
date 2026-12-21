import { mkdir, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parse, TomlError } from "smol-toml"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  GATE_SLOTS_CONFIG_KEY,
  LAND_STRATEGY_CONFIG_KEY,
} from "./commandText.ts"
import { applyBasicSettings, baseBranchProblem } from "./configBasic.ts"
import { applyCaps } from "./configCaps.ts"
import { applyDelivery, applyWatch } from "./configDelivery.ts"
import { applyGates } from "./configGates.ts"
import { applyJournal, DEFAULT_JOURNAL_MEGABYTES } from "./configJournal.ts"
import { applyModels } from "./configModels.ts"
import { applyServices } from "./configServices.ts"
import { applySource } from "./configSource.ts"
import { refuseUnknownKeys } from "./configTable.ts"
import { errorCode, errorMessage } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
  writeFileKeepingMode,
} from "./fsPath.ts"
import { DEFAULT_GATE_SLOTS } from "./gateSlots.ts"
import { LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import { registerServiceSecrets } from "./serviceSecrets.ts"
import { tellStateChange } from "./stateChange.ts"
import { repositoryIdentity } from "./stateHome.ts"
import { DEFAULT_BASE_BRANCH, type FactoryConfig } from "./types.ts"

/** Longest factory.toml the host reads. */
const MAX_FACTORY_SETTINGS_BYTES = 1_048_576

/**
 * Read the local factory settings and whether the file exists, so a present
 * empty file is never mistaken for a missing one. Only a missing config reads
 * as empty text with `exists: false`. A settings link is read where it leads,
 * as it is written there; what is read is a regular file of at most
 * {@link MAX_FACTORY_SETTINGS_BYTES}, so a FIFO is never waited on.
 * @throws {Error} Any read failure other than a missing file, naming the file
 *   and the failure's code; an unreadable file is never treated as empty.
 */
async function readFactoryConfig(root: string): Promise<{ text: string; exists: boolean }> {
  const path = factoryConfigPath(root)
  let text: string | undefined
  try {
    text = await readBoundedStateFile(await canonicalPath(path), MAX_FACTORY_SETTINGS_BYTES)
  } catch (error) {
    throw new Error(`${path} is unreadable (${errorCode(error)})`, { cause: error })
  }
  if (text === undefined) {
    return { text: "", exists: false }
  }
  return { text, exists: true }
}

/** Only a missing config uses defaults; unreadable files must never be treated as empty. */
async function readFactoryConfigText(root: string): Promise<string> {
  return (await readFactoryConfig(root)).text
}

/** Register the service variables to scrub from role and gate environments. */
function applyFactoryConfig(config: FactoryConfig): void {
  registerServiceSecrets(config)
}

/**
 * Read and parse the local factory settings; only a missing file uses defaults.
 * Registers service variables unless `options.apply` is `false`. Reading
 * settings never changes the gate limit held by active runs and proofs.
 * @throws {Error} A read failure other than a missing file, or invalid settings.
 */
async function loadFactoryConfig(
  root: string,
  options: { apply?: boolean } = {},
): Promise<FactoryConfig> {
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  if (options.apply !== false) {
    applyFactoryConfig(config)
  }
  return config
}

/**
 * The base branch the local settings name, or `undefined` when they do not, so a caller can tell a chosen branch from
 * the default one.
 * @throws {Error} A read failure other than a missing file, invalid TOML, or a base branch no ref can have.
 */
async function configuredBaseBranch(root: string): Promise<string | undefined> {
  const value = parseToml(await readFactoryConfigText(root)).base_branch
  if (value === undefined) {
    return undefined
  }
  const problem = baseBranchProblem(value)
  if (problem !== undefined) {
    throw new Error(`factory.toml: ${problem}`)
  }
  return value as string
}

/** Bytes of one megabyte of `journal.max_megabytes`. */
const BYTES_PER_MEGABYTE = 1_048_576

/**
 * The bytes the settings of `root` let its repository's journals take, from the main checkout's settings when `root`
 * has none, as a linked worktree has not. Only `[journal]` is read. With no `root` the default applies.
 * @throws {Error} A read failure other than a missing file, or invalid TOML or `[journal]`.
 */
async function loadJournalByteLimit(root: string | undefined): Promise<number> {
  const config = { journalMaxMegabytes: DEFAULT_JOURNAL_MEGABYTES }
  if (root !== undefined) {
    const own = await readFactoryConfig(root)
    let { text } = own
    if (!own.exists) {
      text = await readFactoryConfigText(await repositoryIdentity(root))
    }
    applyJournal(parseToml(text).journal, config)
  }
  return config.journalMaxMegabytes * BYTES_PER_MEGABYTE
}

/** The local factory settings file every reader and editor uses. */
function factoryConfigPath(root: string): string {
  return join(root, LOCAL_FACTORY_SETTINGS)
}

/**
 * Replace the factory settings with `text`, terminated by exactly one trailing
 * newline when it lacks one. The file is written to a unique sibling and renamed
 * over the target (through a symlinked settings file to its real target), so a
 * crash or a concurrent reader never observes a torn or truncated file. An
 * existing file keeps its permission mode; a new file is private to its owner,
 * and so is a new `.makina` directory. Atomic replacement does not serialize
 * concurrent read-modify-write editors: the last rename wins.
 * @throws {Error} When the directory, temporary file or rename fails.
 */
async function writeFactoryConfigText(root: string, text: string): Promise<void> {
  const path = factoryConfigPath(root)
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const target = await unlessMissing(realpath(path))
  let choice: string
  if (text.endsWith("\n")) {
    choice = text
  } else {
    choice = `${text}\n`
  }
  if (target === undefined) {
    await writeFileAtomic(path, choice, { mode: PRIVATE_FILE_MODE })
  } else {
    await writeFileKeepingMode(target, choice)
  }
  tellStateChange()
}

const FACTORY_KEYS = [
  BASE_BRANCH_CONFIG_KEY,
  LAND_STRATEGY_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  GATE_SLOTS_CONFIG_KEY,
  "task_grain",
  "require_unattended_integration_gate",
  "caps",
  "gates",
  "models",
  "github",
  "gitlab",
  "azure",
  "jira",
  "source",
  "delivery",
  "watch",
  "journal",
] as const

/** Parse and validate `.makina/factory.toml` without registering service secrets. */
function parseFactoryConfig(text: string): FactoryConfig {
  const raw = parseToml(text)
  refuseUnknownKeys(raw, "", FACTORY_KEYS, "the top level")
  const config = initialConfig()
  applyBasicSettings(raw, config)
  applyCaps(raw.caps, config)
  applyGates(raw.gates, config)
  applyModels(raw.models, config)
  applyServices(raw, config)
  applySource(raw, config)
  applyDelivery(raw, config)
  applyWatch(raw, config)
  applyJournal(raw.journal, config)
  return config
}

function initialConfig(): FactoryConfig {
  return {
    baseBranch: DEFAULT_BASE_BRANCH,
    landStrategy: "squash",
    concurrency: 1,
    gateSlots: DEFAULT_GATE_SLOTS,
    developerRetries: 3,
    developerSteps: 100,
    gateCorrections: 3,
    taskAmendments: 3,
    gateConfirmSeconds: 60,
    planGateSeconds: 120,
    agentRetries: 3,
    agentRetryBackoffMs: 500,
    planCriticIterations: 3,
    integrationReviewIterations: 3,
    reviewRounds: 5,
    watchPollSeconds: 60,
    journalMaxMegabytes: DEFAULT_JOURNAL_MEGABYTES,
    gates: [],
    models: {},
  }
}

/** What the parser says before the lines of the file it quotes, so a token written there is never repeated. */
const TOML_ERROR_PREFIX = "Invalid TOML document: "

/**
 * The parsed text of a factory.toml.
 * @throws {Error} When it is not valid TOML: the line, the column and the parser's reason, and nothing of the file's
 *   text, which may hold a token written where a variable's name belongs.
 */
function parseToml(text: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>
  } catch (error) {
    throw invalidTomlError(error)
  }
}

/** The refusal of text the parser could not read: where, and why, without the parser's error or its quoted lines. */
function invalidTomlError(error: unknown): Error {
  const [reason = ""] = errorMessage(error).split("\n", 1)
  let where = ""
  if (error instanceof TomlError) {
    where = `line ${error.line}, column ${error.column}: `
  }
  let stated = reason
  if (reason.startsWith(TOML_ERROR_PREFIX)) {
    stated = reason.slice(TOML_ERROR_PREFIX.length)
  }
  return new Error(`factory.toml is not valid TOML: ${where}${stated}`)
}

export {
  applyFactoryConfig,
  configuredBaseBranch,
  factoryConfigPath,
  loadFactoryConfig,
  loadJournalByteLimit,
  MAX_FACTORY_SETTINGS_BYTES,
  parseFactoryConfig,
  parseToml,
  readFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
}
