/** What both rounds of the live GitHub check share: its settings, its client and its checks. */
import { setTimeout } from "node:timers/promises"
import { parseFactoryConfig } from "@makina/core/config.ts"
import type { GithubApi } from "@makina/core/githubApi.ts"
import type { HostEnvironment } from "@makina/core/hostEnvironment.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import type { FactoryConfig } from "@makina/core/types.ts"

/** The variable the token is read from; the settings name it, as a person's own settings would. */
const TOKEN_VARIABLE = "MAKINA_LIVE_GITHUB_TOKEN"
/** The label the check's source selects by, created in the repository by the check itself. */
const LIVE_LABEL = "live-check"
/** The text a selected issue's title contains. */
const LIVE_TITLE = "live check"
/** How often a reading is taken while it does not yet show what was just written, and how long between readings. */
const SETTLE_READS = 10
const SETTLE_INTERVAL_MS = 3000
/** The remote of the clone that names the repository. */
const REMOTE = "origin"

/** One live check: the clone, the account, the settings under test and the client its setup uses. */
interface LiveCheck {
  readonly root: string
  readonly account: string
  readonly config: FactoryConfig
  /** The repository's API through the bounded client, for what the adapters do not do: the setup and the read-back. */
  readonly api: GithubApi
  /** The environment the adapters read the token from. */
  readonly environment: HostEnvironment
  /** Record that `what` held, or end the check naming it and what was `found` in its place. */
  readonly check: (holds: boolean, what: string, found?: string) => void
}

/**
 * The settings under test, parsed as a person's file is: a GitHub source that selects by label,
 * assignee and title, and request delivery. The repository is left to be read from the remote.
 */
function liveConfig(account: string): FactoryConfig {
  return parseFactoryConfig(
    [
      "[github]",
      `token_env = "${TOKEN_VARIABLE}"`,
      "[source]",
      'kind = "github"',
      'approve = "manual"',
      `labels = ["${LIVE_LABEL}"]`,
      `assignee = "${account}"`,
      `title = "${LIVE_TITLE}"`,
      "[delivery]",
      'kind = "pull_request"',
    ].join("\n"),
  )
}

/**
 * What `read` answers once it `holds`, read again while it does not, for at most
 * {@link SETTLE_READS} reads: what GitHub answers can trail a write by a moment, which a mode that
 * looks again on every pass never notices. The last reading is answered either way, for the check
 * to judge.
 */
function settled<T>(read: () => Promise<T>, holds: (value: T) => boolean): Promise<T> {
  return repeatSequentially(async (attempt) => {
    if (attempt > 0) {
      await setTimeout(SETTLE_INTERVAL_MS)
    }
    const value = await read()
    if (holds(value) || attempt + 1 >= SETTLE_READS) {
      return value
    }
    return REPEAT
  })
}

/** The record a reply is, or a failure naming `what` was asked for. */
function record(reply: unknown, what: string): Record<string, unknown> {
  if (!isPlainRecord(reply)) {
    throw new Error(`GitHub answered ${what} with something other than an object`)
  }
  return reply
}

/** The number GitHub gave what `what` created. */
function createdNumber(reply: unknown, what: string): number {
  const { number } = record(reply, what)
  if (typeof number !== "number") {
    throw new Error(`GitHub answered ${what} without a number`)
  }
  return number
}

export type { LiveCheck }
export {
  createdNumber,
  LIVE_LABEL,
  LIVE_TITLE,
  liveConfig,
  REMOTE,
  record,
  settled,
  TOKEN_VARIABLE,
}
