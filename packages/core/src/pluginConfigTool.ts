/** The `config` tool: reading and narrowly editing the checkout's factory settings. */
import { realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_EDIT_KEYS,
  configKeyList,
  LAND_STRATEGY_CONFIG_KEY,
} from "./commandText.ts"
import {
  factoryConfigPath,
  parseFactoryConfig,
  readFactoryConfig,
  writeFactoryConfigText,
} from "./config.ts"
import { editedConfig } from "./configEdit.ts"
import { errorMessage } from "./errorMessage.ts"
import { MAKINA_PERMISSIONS, toolResult } from "./permissions.ts"
import {
  canonicalDirectory,
  type Log,
  type MakinaTool,
  type ToolExecution,
} from "./pluginContract.ts"
import { isPlainRecord } from "./record.ts"
import { type SessionApi, sessionCheckoutRoot } from "./sessions.ts"
import { LAND_STRATEGIES } from "./types.ts"

/** The JSON Schema of each value the config tool accepts, keyed by the editable settings. */
const CONFIG_VALUE_SCHEMAS: Readonly<
  Record<(typeof CONFIG_EDIT_KEYS)[number], Readonly<Record<string, unknown>>>
> = {
  [BASE_BRANCH_CONFIG_KEY]: { type: "string" },
  [LAND_STRATEGY_CONFIG_KEY]: { type: "string", enum: [...LAND_STRATEGIES] },
  [CONCURRENCY_CONFIG_KEY]: { type: "integer", minimum: 1 },
}

function configToolDefinition(api: SessionApi, log: Log): MakinaTool {
  return {
    name: "config",
    description: `Read or change this session's repository makina factory settings (.makina/factory.toml at the checkout root). action=get returns the parsed config (or its validation error); action=set applies only the provided values — ${configKeyList(", and ")} — validates the result fail-closed, and writes the file only when it parses.`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"] },
        root: {
          type: "string",
          description:
            "Optional absolute checkout root; when given it must be this session's repository root",
        },
        values: {
          type: "object",
          properties: Object.fromEntries(
            CONFIG_EDIT_KEYS.map((key) => [key, CONFIG_VALUE_SCHEMAS[key]]),
          ),
          additionalProperties: false,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    permission: MAKINA_PERMISSIONS.config,
    execute: (input, execution) => configTool({ api, log }, input, execution),
  }
}

/**
 * Read or edit the settings every factory reader uses: the file at the invoking
 * session's checkout root. A supplied root that names a subdirectory or another
 * repository is refused rather than silently retargeted, and an unreadable
 * config is reported as a refusal instead of becoming the defaults.
 */
async function configTool(
  dependencies: { api: SessionApi; log: Log },
  rawInput: unknown,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<{ content: string }> {
  const input = (rawInput ?? {}) as {
    action?: unknown
    root?: unknown
    values?: Record<string, unknown>
  }
  const invalid = validateConfigInput(input)
  if (invalid) {
    return toolResult({ ok: false, error: invalid })
  }
  let root: string
  try {
    root = await configRoot(dependencies.api, input.root as string | undefined, execution)
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
  const path = factoryConfigPath(root)
  let settings: { text: string; exists: boolean }
  try {
    settings = await readFactoryConfig(root)
  } catch (error) {
    return toolResult({ ok: false, error: `refused: cannot read ${path}: ${errorMessage(error)}` })
  }
  if (input.action === "get") {
    return readConfigTool(settings.text, settings.exists)
  }
  return writeConfigTool({
    log: dependencies.log,
    root,
    path,
    text: settings.text,
    values: input.values ?? {},
  })
}

/**
 * The invoking session's checkout root, which an optional supplied root must
 * name exactly (compared after resolving symlinks).
 * @throws {Error} When the session is not in a Git checkout or the root differs.
 */
async function configRoot(
  api: SessionApi,
  supplied: string | undefined,
  execution: Pick<ToolExecution, "sessionID" | "signal">,
): Promise<string> {
  const root = await sessionCheckoutRoot(api, execution.sessionID, execution.signal)
  if (supplied === undefined) {
    return root
  }
  const [actual, expected] = await Promise.all([canonicalDirectory(supplied), realpath(root)])
  if (actual !== expected) {
    throw new Error(
      `refused: ${supplied} is not this session's repository root; use ${root} or omit root`,
    )
  }
  return root
}

function validateConfigInput(input: {
  action?: unknown
  root?: unknown
  values?: Record<string, unknown>
}): string | undefined {
  if (input.action !== "get" && input.action !== "set") {
    return "action must be 'get' or 'set'"
  }
  if (input.root !== undefined && (typeof input.root !== "string" || !isAbsolute(input.root))) {
    return "root must be an absolute repository path"
  }
  if (input.values !== undefined && !isPlainRecord(input.values)) {
    return "values must be an object"
  }
}

/** Parse the settings for `get`; `exists` reports the file itself, so an empty file is present. */
function readConfigTool(text: string, exists: boolean): { content: string } {
  try {
    return toolResult({ ok: true, exists, config: parseFactoryConfig(text) })
  } catch (error) {
    return toolResult({ ok: false, exists, error: errorMessage(error) })
  }
}

/** Reject unknown editor keys and untyped or invalid settings before writing TOML; never create a commit. */
async function writeConfigTool(options: {
  log: Log
  root: string
  path: string
  text: string
  values: unknown
}): Promise<{ content: string }> {
  const { log, root, path, text, values } = options
  try {
    const edited = editedConfig(text, values)
    // An edit that changes nothing never creates .makina/ or rewrites the file.
    if (edited.text === text) {
      return toolResult({ ok: true, unchanged: true, config: edited.config })
    }
    await writeFactoryConfigText(root, edited.text)
    log(`config updated in ${path}`)
    return toolResult({ ok: true, config: edited.config })
  } catch (error) {
    return toolResult({ ok: false, error: errorMessage(error) })
  }
}

export { configToolDefinition }
