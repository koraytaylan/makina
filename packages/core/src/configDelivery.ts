import { refuseUnknownKeys, tableValue } from "./configTable.ts"
import { type DeliverySettings, type FactoryConfig, FORGE_KINDS, type ForgeKind } from "./types.ts"

/** The ways a finished plan is delivered; `local` lands it on the base branch in place. */
const DELIVERY_KINDS = ["local", "pull_request"] as const

/** The keys `[delivery]` takes for each kind, in the order a refusal lists them. */
const LOCAL_KEYS = ["kind"] as const
const PULL_REQUEST_KEYS = ["kind", "forge", "remote", "draft"] as const

/** The Git remote a request's branch is pushed to, when the file names none. */
const DEFAULT_DELIVERY_REMOTE = "origin"

/** The least and most seconds continuous mode waits between looks. */
const MIN_POLL_SECONDS = 15
const MAX_POLL_SECONDS = 3600

/** A remote name Git takes as a name and never as an option: unspaced and not leading with a dash. */
const REMOTE_NAME = /^[^\s-]\S*$/u

/** The keys `[watch]` takes. */
const WATCH_KEYS = ["poll_seconds"] as const

/**
 * Read `[delivery]` into `config`; call it after the services, whose tables it depends on.
 * `kind = "local"` is the default spelt out and leaves `delivery` absent.
 * @throws {Error} When the table is malformed or no forge table can serve it.
 */
function applyDelivery(raw: Record<string, unknown>, config: FactoryConfig): void {
  const table = tableValue(raw.delivery, "delivery")
  if (table === undefined) {
    return
  }
  const { kind } = table
  if (kind === "local") {
    refuseUnknownKeys(table, "delivery", LOCAL_KEYS, '[delivery] with kind = "local"')
    return
  }
  if (kind !== "pull_request") {
    refuseUnknownKeys(table, "delivery", PULL_REQUEST_KEYS)
    throw new Error(
      `factory.toml: delivery.kind must be ${DELIVERY_KINDS.map((k) => `'${k}'`).join(" or ")}`,
    )
  }
  refuseUnknownKeys(table, "delivery", PULL_REQUEST_KEYS, '[delivery] with kind = "pull_request"')
  config.delivery = pullRequestDelivery(table, config)
}

function pullRequestDelivery(
  table: Record<string, unknown>,
  config: FactoryConfig,
): DeliverySettings {
  const forge = deliveryForge(table.forge, config)
  const delivery: DeliverySettings = {
    kind: "pull_request",
    remote: deliveryRemote(table.remote),
    draft: deliveryDraft(table.draft),
  }
  if (forge !== undefined) {
    delivery.forge = forge
  }
  return delivery
}

/**
 * The forge a request goes to. When the file names none, the forge is read from the remote's host
 * later, so at least one forge table must exist to be read.
 */
function deliveryForge(value: unknown, config: FactoryConfig): ForgeKind | undefined {
  if (value === undefined) {
    if (config.github === undefined && config.gitlab === undefined && config.azure === undefined) {
      throw new Error(
        "factory.toml: delivery.kind 'pull_request' without delivery.forge needs a [github], [gitlab] or [azure] table, because the forge is then read from the remote's host",
      )
    }
    return undefined
  }
  const forge = FORGE_KINDS.find((candidate) => candidate === value)
  if (forge === undefined) {
    throw new Error("factory.toml: delivery.forge must be 'github', 'gitlab' or 'azure'")
  }
  if (config[forge] === undefined) {
    throw new Error(`factory.toml: delivery.forge '${forge}' needs a [${forge}] table`)
  }
  return forge
}

function deliveryRemote(value: unknown): string {
  if (value === undefined) {
    return DEFAULT_DELIVERY_REMOTE
  }
  if (typeof value !== "string" || !REMOTE_NAME.test(value)) {
    throw new Error(
      "factory.toml: delivery.remote must be a Git remote name without whitespace that does not start with '-'",
    )
  }
  return value
}

function deliveryDraft(value: unknown): boolean {
  if (value === undefined) {
    return false
  }
  if (typeof value !== "boolean") {
    throw new Error("factory.toml: delivery.draft must be a boolean")
  }
  return value
}

/**
 * Read `[watch]` into `config`.
 * @throws {Error} When the table is malformed or its interval is outside the bounds.
 */
function applyWatch(raw: Record<string, unknown>, config: FactoryConfig): void {
  const table = tableValue(raw.watch, "watch")
  if (table === undefined) {
    return
  }
  refuseUnknownKeys(table, "watch", WATCH_KEYS)
  const seconds = table.poll_seconds
  if (seconds === undefined) {
    return
  }
  if (
    typeof seconds !== "number" ||
    !Number.isInteger(seconds) ||
    seconds < MIN_POLL_SECONDS ||
    seconds > MAX_POLL_SECONDS
  ) {
    throw new Error(
      `factory.toml: watch.poll_seconds must be an integer from ${MIN_POLL_SECONDS} to ${MAX_POLL_SECONDS}`,
    )
  }
  config.watchPollSeconds = seconds
}

export { applyDelivery, applyWatch }
