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
 * Refuse the first key of `table` that `keys` does not list, naming the keys the table takes. The
 * older tables ignore unknown keys; the tables of sources and delivery refuse them, because a
 * misspelt key would otherwise leave a setting silently unset.
 * @param scope How the message names the table, `[name]` unless the keys depend on a `kind`.
 * @throws {Error} When the table holds a key outside `keys`.
 */
function refuseUnknownKeys(
  table: Record<string, unknown>,
  name: string,
  keys: readonly string[],
  scope = `[${name}]`,
): void {
  const unknown = Object.keys(table).find((key) => !keys.includes(key))
  if (unknown !== undefined) {
    throw new Error(
      `factory.toml: ${name}.${unknown} is not a setting; ${scope} takes ${keys.join(", ")}`,
    )
  }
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
