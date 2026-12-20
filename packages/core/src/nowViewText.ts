/** The small text helpers the Now view's modules share: bounded one-line text, clocks and names. */
import type { DashboardWork } from "./dashboardWork.ts"
import { printableStart } from "./excerpt.ts"
import type { IntakeSourceKind } from "./intakeRecordShape.ts"
import { formatTokenCount, type TokenTotals, totalTokens } from "./tokenUsage.ts"

/** A run of white space, which one-line text turns into a single space. */
const WHITE_SPACE = /\s+/gu

/** A key made only of digits, which a numbered tracker says with a hash. */
const NUMBERED_KEY = /^\d+$/u

/** What each tracker's item is called, as a person says it. */
const SOURCE_LABELS: Readonly<Record<IntakeSourceKind, string>> = {
  github: "github issue",
  gitlab: "gitlab issue",
  azure: "azure work item",
  jira: "jira issue",
}

/** `text` on one printable line of at most `limit` characters, cut at its end with a mark. */
function oneLine(text: string, limit: number): string {
  return printableStart(text.replace(WHITE_SPACE, () => " ").trim(), limit)
}

/** `text` with its first letter lower case, for a sentence that continues another. */
function lowerFirst(text: string): string {
  return `${text.slice(0, 1).toLowerCase()}${text.slice(1)}`
}

/** Milliseconds in a second, a minute, an hour and a day. */
const SECOND_MS = 1000
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
/** Seconds and minutes in the next unit, which a clock pads to two digits. */
const SIXTY = 60
const PAD_DIGITS = 2

/** `value` as two digits. */
function twoDigits(value: number): string {
  return String(value).padStart(PAD_DIGITS, "0")
}

/**
 * A running clock for `ms` milliseconds: `m:ss` under an hour (`0:48`, `38:20`) and `1h 04m` from an
 * hour on. Never negative.
 */
function clockOfMs(ms: number): string {
  const elapsed = Math.max(0, ms)
  const hours = Math.floor(elapsed / HOUR_MS)
  const minutes = Math.floor(elapsed / MINUTE_MS) % SIXTY
  if (hours > 0) {
    return `${hours}h ${twoDigits(minutes)}m`
  }
  return `${minutes}:${twoDigits(Math.floor(elapsed / SECOND_MS) % SIXTY)}`
}

/** The running clock of something begun at `startedAt`, read at `now`. */
function clockText(now: number, startedAt: number): string {
  return clockOfMs(now - startedAt)
}

/** A coarse age for `ms` milliseconds: `45s`, `12m`, `2h 10m`, `2d`. Never negative. */
function ageOfMs(ms: number): string {
  const elapsed = Math.max(0, ms)
  if (elapsed >= DAY_MS) {
    return `${Math.floor(elapsed / DAY_MS)}d`
  }
  if (elapsed >= HOUR_MS) {
    return `${Math.floor(elapsed / HOUR_MS)}h ${Math.floor(elapsed / MINUTE_MS) % SIXTY}m`
  }
  if (elapsed >= MINUTE_MS) {
    return `${Math.floor(elapsed / MINUTE_MS)}m`
  }
  return `${Math.floor(elapsed / SECOND_MS)}s`
}

/** How long it has been since `since`, coarsely, read at `now`. */
function ageText(now: number, since: number): string {
  return ageOfMs(now - since)
}

/** The same age told as a past: `14m ago`. */
function agoText(now: number, since: number): string {
  return `${ageText(now, since)} ago`
}

/** The compact tokens of a tally, or undefined while none were spent. */
function tokensText(tokens: TokenTotals | undefined): string | undefined {
  if (tokens === undefined || totalTokens(tokens) === 0) {
    return undefined
  }
  return formatTokenCount(totalTokens(tokens))
}

/** An item's key as a person says it: `#128` for a numbered issue, the key itself otherwise. */
function itemLabel(key: string): string {
  if (NUMBERED_KEY.test(key)) {
    return `#${key}`
  }
  return key
}

/** `parts` joined by the middle dot the view separates a line's parts with, none of them empty. */
function dotted(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part !== "").join(" · ")
}

/** The notice shared by views when the bounded tracker listing cannot establish total counts. */
function workListingNote(work?: DashboardWork): string | undefined {
  if (work?.nextPage !== undefined) {
    return `Page ${work.nextPage} and later are unchecked. Counts are incomplete.`
  }
  return undefined
}

export {
  ageOfMs,
  ageText,
  agoText,
  clockOfMs,
  clockText,
  dotted,
  itemLabel,
  lowerFirst,
  oneLine,
  SOURCE_LABELS,
  tokensText,
  workListingNote,
}
