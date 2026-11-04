import { readFile, writeFile } from "node:fs/promises"
import { join, posix } from "node:path"
import { CHECKPOINT_FILE } from "./checkpoint.ts"
import { unlessMissing } from "./fsPath.ts"
import { git } from "./git.ts"
import { FACTORY_STATE_PATH, LOCAL_FACTORY_SETTINGS, MAKINA_DIR } from "./gitStatus.ts"
import { trailingNewlinesPattern } from "./patterns.ts"

const TRAILING_SLASH_PATTERN = /\/$/u

/** A file name under the state directory; `git check-ignore` needs a path, not a directory. */
const FACTORY_STATE_PROBE = `${FACTORY_STATE_PATH}/${CHECKPOINT_FILE}`

/** `git check-ignore` exits 1 when none of the queried paths is ignored. */
const CHECK_IGNORE_NONE_IGNORED = 1

/** `git check-ignore -v -n` line: `<source>:<line>:<pattern>\t<path>`, empty fields when unmatched. */
const CHECK_IGNORE_LINE_PATTERN =
  /^(?<source>[^:\t]*):(?<line>\d*):(?<pattern>[^\t]*)\t(?<path>.*)$/u

/**
 * Ensure committed ignore rules cover `.makina/factory/` and the local settings.
 * Returns true when an ignore file changed (the caller commits it on the base
 * branch before the run branches off it).
 */
async function ensureGitignore(root: string): Promise<boolean> {
  // Older scaffolds un-ignored the local settings; drop that exception first so
  // the coverage probe below sees the repaired rules.
  const nestedChanged = await dropLegacySettingsException(root)
  const path = join(root, ".gitignore")
  const text = await unlessMissing(readFile(path, "utf8"), "")
  const rules = text.split("\n").map((line) => line.trim().replace(TRAILING_SLASH_PATTERN, ""))
  const tracked = await trackedIgnoreCoverage(root)
  // Git cannot re-include a file below an excluded directory, so a whole-directory
  // rule covers both the factory state and the local settings.
  const directoryRules = [MAKINA_DIR, `/${MAKINA_DIR}`]
  const coversState =
    tracked.has(FACTORY_STATE_PROBE) ||
    rules.some((rule) =>
      [...directoryRules, FACTORY_STATE_PATH, `/${FACTORY_STATE_PATH}`].includes(rule),
    )
  const coversSettings =
    tracked.has(LOCAL_FACTORY_SETTINGS) ||
    rules.some((rule) =>
      [...directoryRules, LOCAL_FACTORY_SETTINGS, `/${LOCAL_FACTORY_SETTINGS}`].includes(rule),
    )
  if (coversState && coversSettings) {
    return nestedChanged
  }
  let choice2: string[]
  if (coversState) {
    choice2 = []
  } else {
    choice2 = [`/${FACTORY_STATE_PATH}/`]
  }
  let choice3: string[]
  if (coversSettings) {
    choice3 = []
  } else {
    choice3 = [`/${LOCAL_FACTORY_SETTINGS}`]
  }
  const missing = [...choice2, ...choice3]
  let choice4: string
  if (text === "") {
    choice4 = ""
  } else {
    choice4 = text.replace(trailingNewlinesPattern, "\n")
  }
  const next = `${choice4}\n# Makina factory state and local settings\n${missing.join("\n")}\n`
  await writeFile(path, next)
  return true
}

/** Remove a legacy `!/factory.toml` exception from `.makina/.gitignore`; true when it changed. */
async function dropLegacySettingsException(root: string): Promise<boolean> {
  const nestedPath = join(root, MAKINA_DIR, ".gitignore")
  const nested = await unlessMissing(readFile(nestedPath, "utf8"))
  if (nested === undefined) {
    return false
  }
  const lines = nested.split("\n")
  const filtered = lines.filter((line) => line.trim() !== "!/factory.toml")
  if (filtered.length === lines.length) {
    return false
  }
  await writeFile(nestedPath, filtered.join("\n"))
  return true
}

/**
 * Ask Git which factory paths a tracked, in-repository `.gitignore` ignores, so
 * nested scaffolds, wildcards and negations are evaluated exactly as Git does.
 * Per-user sources (`core.excludesFile`, `.git/info/exclude`) and untracked
 * ignore files are not shared with other checkouts and never count as coverage.
 * Outside a repository nothing counts, leaving the literal root rules to decide.
 */
async function trackedIgnoreCoverage(root: string): Promise<Set<string>> {
  const probe = await git(root, [
    "check-ignore",
    "--verbose",
    "--non-matching",
    "--no-index",
    "--",
    FACTORY_STATE_PROBE,
    LOCAL_FACTORY_SETTINGS,
  ])
  if (probe.code !== 0 && probe.code !== CHECK_IGNORE_NONE_IGNORED) {
    return new Set()
  }
  const matches = probe.stdout
    .split("\n")
    .map((line) => CHECK_IGNORE_LINE_PATTERN.exec(line)?.groups)
    .filter(
      (match): match is Record<string, string> =>
        match !== undefined &&
        match.source !== "" &&
        match.pattern !== "" &&
        !match.pattern.startsWith("!") &&
        !(posix.isAbsolute(match.source) || match.source.startsWith(".git/")) &&
        posix.basename(match.source) === ".gitignore",
    )
  const tracked = await Promise.all(
    matches.map(
      async (match) =>
        (await git(root, ["ls-files", "--error-unmatch", "--", match.source])).code === 0,
    ),
  )
  return new Set(matches.filter((_, index) => tracked[index]).map((match) => match.path))
}

export { ensureGitignore }
