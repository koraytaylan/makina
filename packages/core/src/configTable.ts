import { printableStart } from "./excerpt.ts"
import { secureServiceUrl } from "./httpClient.ts"
import { isPlainRecord } from "./record.ts"

/**
 * A name an environment variable carries by convention: upper case. A lower-case letter is refused
 * on purpose, because a token pasted here by mistake (`ghp_...`) would otherwise pass as a name and
 * be repeated by the refusal that later reports the variable as unset.
 */
const ENVIRONMENT_NAME = /^[A-Z_][A-Z0-9_]*$/u

/** Trailing slashes of a service URL, dropped so a path appended to it never doubles one. */
const TRAILING_SLASHES = /\/+$/u

const BARE_KEY = /^[A-Za-z0-9_-]+$/u
const MAX_KEY_EXCERPT = 80
const MISSING_SUFFIX_SCORE = 2

/** Whether one insertion, deletion, substitution or adjacent swap changes `key` into `setting`. */
function oneKeyEdit(key: string, setting: string): boolean {
  const lengthDifference = key.length - setting.length
  if (Math.abs(lengthDifference) > 1) {
    return false
  }
  const sharedLength = Math.min(key.length, setting.length)
  let index = 0
  while (index < sharedLength && key[index] === setting[index]) {
    index += 1
  }
  const next = index + 1
  if (lengthDifference > 0) {
    return key.slice(next) === setting.slice(index)
  }
  if (lengthDifference < 0) {
    return key.slice(index) === setting.slice(next)
  }
  return (
    key.slice(next) === setting.slice(next) ||
    (key[index] === setting[next] &&
      key[next] === setting[index] &&
      key.slice(next + 1) === setting.slice(next + 1))
  )
}

function settingMatchScore(key: string, setting: string): number {
  if (key === setting) {
    return 0
  }
  if (oneKeyEdit(key, setting)) {
    return 1
  }
  if (setting.startsWith(`${key}_`)) {
    return MISSING_SUFFIX_SCORE
  }
  return Number.POSITIVE_INFINITY
}

/** Suggest a uniquely close key, including one with a missing suffix such as `_ms`. */
function closestSetting(unknown: string, keys: readonly string[]): string | undefined {
  if (unknown.length > MAX_KEY_EXCERPT) {
    return undefined
  }
  const key = unknown.toLowerCase()
  let suggested: string | undefined
  let closest = Number.POSITIVE_INFINITY
  for (const setting of keys) {
    const score = settingMatchScore(key, setting)
    if (score < closest) {
      suggested = setting
      closest = score
    } else if (score === closest) {
      suggested = undefined
    }
  }
  return suggested
}

/**
 * The table `raw` holds under `name`, or undefined when the file has none.
 * @throws {Error} When the entry is not a table.
 */
function tableValue(raw: unknown, name: string): Record<string, unknown> | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (!isPlainRecord(raw)) {
    throw new Error(`factory.toml: ${name} must be a table`)
  }
  return raw
}

/**
 * Refuse the first key outside the declared schema, naming the valid settings and a likely correction.
 * @param name The path to the table, or empty for the top level.
 * @param scope The table label a refusal shows, including its `kind` when that constrains the keys.
 */
function refuseUnknownKeys(
  table: Record<string, unknown>,
  name: string,
  keys: readonly string[],
  scope = `[${name}]`,
): void {
  const unknown = Object.keys(table).find((key) => !keys.includes(key))
  if (unknown === undefined) {
    return
  }
  let path = printableStart(unknown, MAX_KEY_EXCERPT)
  if (!BARE_KEY.test(path)) {
    path = JSON.stringify(path)
  }
  if (name !== "") {
    path = `${name}.${path}`
  }
  const suggested = closestSetting(unknown, keys)
  let correction = ""
  if (suggested !== undefined) {
    correction = `. Did you mean '${suggested}'?`
  }
  throw new Error(
    `factory.toml: ${path} is not a setting; ${scope} takes ${keys.join(", ")}${correction}`,
  )
}

/**
 * The name of the environment variable that holds a secret. The settings never hold the secret, so
 * a value that cannot be a variable name is refused without being repeated.
 * @param noun What the variable holds, as the refusal says it.
 * @throws {Error} When the value is missing or is not a variable name.
 */
function environmentName(value: unknown, setting: string, noun: string): string {
  if (value === undefined) {
    throw new Error(`factory.toml: ${setting} is required`)
  }
  if (typeof value !== "string" || !ENVIRONMENT_NAME.test(value)) {
    throw new Error(
      `factory.toml: ${setting} must be the upper-case name of an environment variable, not the ${noun} itself`,
    )
  }
  return value
}

/**
 * A service's base URL: `fallback` when the file sets none, validated as a URL no token travels over
 * in clear text, and without a trailing slash.
 * @throws {Error} When no URL is set and there is no fallback, or the URL is refused.
 */
function serviceUrl(value: unknown, setting: string, fallback?: string): string {
  const chosen = value ?? fallback
  if (chosen === undefined) {
    throw new Error(`factory.toml: ${setting} is required`)
  }
  if (typeof chosen !== "string") {
    throw new Error(`factory.toml: ${setting} must be a URL`)
  }
  return secureServiceUrl(chosen, setting).replace(TRAILING_SLASHES, "")
}

/**
 * Text a setting names: present, not blank, and without a NUL byte.
 * @throws {Error} When the value is not such text.
 */
function nonBlankText(value: unknown, setting: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw new Error(`factory.toml: ${setting} must be non-empty text`)
  }
  return value
}

export { environmentName, nonBlankText, refuseUnknownKeys, serviceUrl, tableValue }
