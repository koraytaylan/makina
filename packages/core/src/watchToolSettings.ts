/**
 * Proposed `[source]` edits, selected-item summaries, and guarded settings rollback for the `watch`
 * tool (`pluginWatchTool.ts`).
 */
import { rm } from "node:fs/promises"
import {
  factoryConfigPath,
  parseFactoryConfig,
  readFactoryConfig,
  writeFactoryConfigText,
} from "./config.ts"
import {
  editedSource,
  missingServiceTable,
  type ServiceKind,
  serviceTableExample,
  sourceNamed,
} from "./configSourceEdit.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import type { Log } from "./pluginContract.ts"
import { workSourceOf } from "./services.ts"
import type { FactoryConfig } from "./types.ts"

/** The most item keys one answer lists; the rest are counted. */
const MAX_LISTED_ITEMS = 25

/** The settings a call would run with: the file's, or the file's with its source replaced. */
interface ProposedSettings {
  readonly existed: boolean
  readonly previousText: string
  readonly text: string
  readonly config: FactoryConfig
  /** Whether `text` differs from the file. */
  readonly changed: boolean
}

/** The items a source selects now: how many, and the keys of the first of them. */
interface SelectedItems {
  readonly items: number
  readonly keys: readonly string[]
  /** How many selected items `keys` leaves out; absent when it names them all. */
  readonly more?: number
}

/** Why a source of `kind` cannot be set here, with the table a person adds. */
function serviceTableRefusal(kind: ServiceKind): string {
  const example = serviceTableExample(kind)
  return refusalOf(
    `${sourceNamed(kind)} needs a [${kind}] table in .makina/factory.toml, and this tool never writes one, because it says where a token is sent. A person adds it, with their own values and with the variables it names set where the host starts, for example:\n${example}`,
  )
}

/**
 * The settings the call would run with.
 * @throws {Error} A refusal when the file cannot be read or edited, or the result does not parse.
 */
async function proposedSettings(root: string, source: unknown): Promise<ProposedSettings> {
  const { text, exists } = await readFactoryConfig(root)
  if (source === undefined) {
    return {
      existed: exists,
      previousText: text,
      text,
      config: parseFactoryConfig(text),
      changed: false,
    }
  }
  const missing = missingServiceTable(text, source)
  if (missing !== undefined) {
    throw new Error(serviceTableRefusal(missing))
  }
  const edited = editedSource(text, source)
  return { existed: exists, previousText: text, ...edited, changed: edited.text !== text }
}

/**
 * List the tracker `config` names once, or answer undefined when its work is the plan records.
 * @throws {Error} What the listing fails with, which never quotes a token.
 */
async function selectedItems(
  root: string,
  config: FactoryConfig,
  signal: AbortSignal,
): Promise<SelectedItems | undefined> {
  const source = await workSourceOf({ root, config })
  if (source === undefined) {
    return undefined
  }
  const listed = await source.items(signal, { includeParts: false })
  const keys = listed.slice(0, MAX_LISTED_ITEMS).map((item) => item.key)
  if (listed.length > keys.length) {
    return { items: listed.length, keys, more: listed.length - keys.length }
  }
  return { items: listed.length, keys }
}

/** How a call's settings relate to the file, as its answer says it. */
function settingsState(proposal: ProposedSettings, saved: boolean): string {
  if (!proposal.changed) {
    return "unchanged"
  }
  if (saved) {
    return "saved"
  }
  return "not saved"
}

/** What `writeFactoryConfigText` actually persisted on disk for `proposal.text`. */
function persistedText(text: string): string {
  if (text.endsWith("\n")) {
    return text
  }
  return `${text}\n`
}

/**
 * Roll back a source edit made by `pluginWatchTool` when starting the watch fails or throws,
 * removing a newly created file when none existed before and leaving concurrent user edits intact.
 */
async function rollbackProposedSettings(
  root: string,
  proposal: ProposedSettings,
  log: Log,
): Promise<boolean> {
  if (!proposal.changed) {
    return false
  }
  try {
    const current = await readFactoryConfig(root)
    if (current.text !== proposal.text && current.text !== persistedText(proposal.text)) {
      log(`skipping rollback of ${factoryConfigPath(root)} because it changed concurrently`)
      return true
    }
    if (proposal.existed) {
      await writeFactoryConfigText(root, proposal.previousText)
    } else {
      await rm(factoryConfigPath(root), { force: true })
    }
    return false
  } catch (error) {
    log(`failed to roll back ${factoryConfigPath(root)}: ${errorMessage(error)}`)
    return true
  }
}

export type { ProposedSettings, SelectedItems }
export {
  MAX_LISTED_ITEMS,
  proposedSettings,
  rollbackProposedSettings,
  selectedItems,
  settingsState,
}
