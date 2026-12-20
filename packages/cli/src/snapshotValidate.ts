/**
 * The deploy's load check: before a deploy names a snapshot in the Claude Code settings, Claude Code's own
 * `claude plugin validate` reads each plugin folder the snapshot serves (makina and its guard plugin) the
 * way a session loads it, and any error it reports refuses the deploy. A hooks module the mod loader
 * refuses would otherwise reach every new session as a plugin that does not load.
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { executionEnvironment, removeBuildDirectory, shellQuote } from "@makina/core/execution.ts"
import { parseJsonTextOrError } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { runShell } from "@makina/core/runShell.ts"
import { GUARD_PLUGIN_FOLDER } from "./claudeSettings.ts"
import { hooksRuntimeErrors } from "./hooksRuntime.ts"
import { findProgram, type ProgramFinder } from "./hosts.ts"

/** The load errors Claude Code reports for one plugin folder; none means it loads. */
type PluginValidator = (pluginDir: string) => Promise<readonly string[]>

/** The longest a validation may take; it reads the manifest and compiles the hooks modules. */
const VALIDATE_TIMEOUT_MS = 120_000

/** The error of a report that is not the validator's JSON report. */
const UNREADABLE_REPORT = "claude plugin validate did not write a readable report"
/** How much of `claude plugin validate` shell output to keep when it leaves no readable report. */
const UNREADABLE_OUTPUT_EXCERPT = 500

/** The `path: message` lines of one report section's errors, or the unreadable line when it has no error list. */
function sectionErrors(section: unknown): string[] {
  if (!(isPlainRecord(section) && Array.isArray(section.errors))) {
    return [UNREADABLE_REPORT]
  }
  return section.errors.map((error: unknown) => {
    if (!isPlainRecord(error)) {
      return UNREADABLE_REPORT
    }
    return `${String(error.path)}: ${String(error.message)}`
  })
}

/**
 * Every error of a validation report: the manifest's and each content file's, such as a hooks module the
 * loader refuses. The plugin directory's submission findings and the folder digest are not load errors.
 */
function reportErrors(text: string): string[] {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value)) {
    return [UNREADABLE_REPORT]
  }
  const { manifest, contents } = parsed.value
  if (!Array.isArray(contents)) {
    return [UNREADABLE_REPORT]
  }
  return [manifest, ...contents].flatMap(sectionErrors)
}

/** The program Claude Code runs as, whose validator reads a plugin folder. */
const CLAUDE_PROGRAM = "claude"

/** Refuses when `claude` is absent from `PATH`; returns its path when installed. */
async function requireClaudeProgram(
  find: ProgramFinder = findProgram,
  pluginDir?: string,
): Promise<string> {
  const claude = await find(CLAUDE_PROGRAM)
  if (claude === undefined) {
    let target = ""
    if (pluginDir !== undefined) {
      target = ` ${pluginDir}`
    }
    throw new Error(
      refusalOf(
        `Claude Code is not installed here (no ${CLAUDE_PROGRAM} program on PATH), so makina cannot check that it would load${target}; install Claude Code and try again, or install makina for OpenCode alone`,
      ),
    )
  }
  return claude
}

/**
 * The load errors Claude Code reports for `pluginDir`. The report is written to a file in a private scratch directory,
 * since a shell's captured output is bounded and the report is not; the scratch directory and the plugin folder's
 * build directory that holds it are removed afterwards.
 * @throws {Error} A refusal when no `claude` program is found (by `find`, on makina's search path by default), so
 *   a machine without Claude Code is told so rather than given an unreadable report.
 */
async function claudePluginErrors(
  pluginDir: string,
  find: ProgramFinder = findProgram,
): Promise<string[]> {
  const claude = await requireClaudeProgram(find, pluginDir)
  const scratch = await executionEnvironment(pluginDir)
  const report = join(scratch.scratch, "validate.json")
  try {
    const result = await runShell(
      pluginDir,
      `${shellQuote(claude)} plugin validate --json ${shellQuote(pluginDir)} > ${shellQuote(report)}`,
      undefined,
      VALIDATE_TIMEOUT_MS,
    )
    const text = await readFile(report, "utf8").catch(() => "")
    const errors = reportErrors(text)
    if (
      errors.length === 1 &&
      errors[0] === UNREADABLE_REPORT &&
      (result.code !== 0 || result.output.trim() !== "")
    ) {
      const detail = excerpt(result.output.trim(), UNREADABLE_OUTPUT_EXCERPT)
      if (detail !== "") {
        return [`${UNREADABLE_REPORT} (exit ${result.code}): ${detail}`]
      }
      return [`${UNREADABLE_REPORT} (exit ${result.code})`]
    }
    if (result.code !== 0 && errors.length === 0) {
      const detail = excerpt(result.output.trim(), UNREADABLE_OUTPUT_EXCERPT)
      return [`claude plugin validate exited with status ${result.code}${detail && `: ${detail}`}`]
    }
    return errors
  } finally {
    await scratch.dispose()
    await removeBuildDirectory(pluginDir)
  }
}

/**
 * The load errors of one plugin folder: Claude Code's own validator's, then those of running its hooks modules
 * in a runtime without `Bun`, which the validator does not do. The second check waits for the first, since a
 * folder the validator refuses may have no module worth building.
 */
async function pluginLoadErrors(
  pluginDir: string,
  validate: PluginValidator = claudePluginErrors,
): Promise<readonly string[]> {
  const errors = await validate(pluginDir)
  if (errors.length > 0) {
    return errors
  }
  return hooksRuntimeErrors(pluginDir)
}

/**
 * Refuses a snapshot that Claude Code would not load: every plugin folder it serves must validate with no
 * error, and its hooks modules must load without `Bun`. Nothing is named in the settings before this passes.
 * @throws {Error} Naming the folder and its errors.
 */
async function requireLoadablePlugins(
  snapshot: string,
  validate: PluginValidator = (pluginDir) => pluginLoadErrors(pluginDir),
): Promise<void> {
  const folders = [snapshot, join(snapshot, GUARD_PLUGIN_FOLDER)]
  const allErrors = await Promise.all(folders.map((pluginDir) => validate(pluginDir)))
  const failedIndex = allErrors.findIndex((errors) => errors.length > 0)
  if (failedIndex !== -1) {
    const pluginDir = folders[failedIndex] ?? snapshot
    const errors = allErrors[failedIndex] ?? []
    throw new Error(
      `refused: Claude Code would not load ${pluginDir}, so nothing was deployed: ${errors.join("; ")}`,
    )
  }
}

export type { PluginValidator }
export {
  claudePluginErrors,
  pluginLoadErrors,
  reportErrors,
  requireClaudeProgram,
  requireLoadablePlugins,
}
