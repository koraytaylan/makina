import { mkdir, readFile, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parse } from "smol-toml"
import { applyBasicSettings, baseBranchProblem } from "./configBasic.ts"
import { applyCaps } from "./configCaps.ts"
import { applyDelivery, applyWatch } from "./configDelivery.ts"
import { applyGates } from "./configGates.ts"
import { applyJournal, DEFAULT_JOURNAL_MEGABYTES } from "./configJournal.ts"
import { applyModels } from "./configModels.ts"
import { applyServices } from "./configServices.ts"
import { applySource } from "./configSource.ts"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing, writeFileKeepingMode } from "./fsPath.ts"
import { applyGateSlotLimit, DEFAULT_GATE_SLOTS } from "./gateSlots.ts"
import { LOCAL_FACTORY_SETTINGS } from "./gitStatus.ts"
import { registerServiceSecrets } from "./serviceSecrets.ts"
import { repositoryIdentity } from "./stateHome.ts"
import { DEFAULT_BASE_BRANCH, type FactoryConfig } from "./types.ts"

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
 * has none, as a linked worktree has not. Only `[journal]` is read, so asking changes none of the process-wide bounds
 * that parsing the whole file sets. With no `root` the default applies.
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
 * crash or a concurrent reader never observes a torn or truncated file, and an
 * existing file keeps its permission mode. Atomic replacement does not serialize
 * concurrent read-modify-write editors: the last rename wins.
 * @throws {Error} When the directory, temporary file or rename fails.
 */
async function writeFactoryConfigText(root: string, text: string): Promise<void> {
  const path = factoryConfigPath(root)
  await mkdir(dirname(path), { recursive: true })
  const target = await unlessMissing(realpath(path), path)
  let choice: string
  if (text.endsWith("\n")) {
    choice = text
  } else {
    choice = `${text}\n`
  }
  // An existing file keeps its exact permissions; a new one gets the default creation mode.
  await writeFileKeepingMode(target, choice)
}

/**
 * Parse `.makina/factory.toml` text into a validated config. Unknown keys —
 * obsolete keys left over from an older schema — are ignored so existing
 * config files survive schema changes; known keys fail closed. The tables of
 * services, sources and delivery are newer and refuse unknown keys.
 *
 * The parsed settings also set the process-wide bound on concurrent gate
 * executions, so the gates of the run they belong to share the free slots, and
 * add the variables they name for a service's token or account to those every
 * role and gate environment goes without (`registerServiceSecrets`).
 */
function parseFactoryConfig(text: string): FactoryConfig {
  const raw = parseToml(text)
  const config = initialConfig()
  applyBasicSettings(raw, config)
  applyGateSlotLimit(config.gateSlots)
  applyCaps(raw.caps, config)
  applyGates(raw.gates, config)
  applyModels(raw.models, config)
  applyServices(raw, config)
  registerServiceSecrets(config)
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

export {
  configuredBaseBranch,
  factoryConfigPath,
  loadFactoryConfig,
  loadJournalByteLimit,
  parseFactoryConfig,
  readFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
}
