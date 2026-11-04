import { parse as parseYaml } from "yaml"
import { errorMessage } from "./errorMessage.ts"
import { MERGED_AS_KEY } from "./externalKeys.ts"
import { frontmatterHeaderPattern } from "./patterns.ts"
import { isPlainRecord } from "./record.ts"

/** A plan document or task packet fails the factory's executable-input contract. */
class PlanError extends Error {}

/** A document's opening YAML frontmatter mapping and the text after its closing delimiter. */
interface Frontmatter {
  meta: Record<string, unknown>
  body: string
}

/**
 * Split a document's opening frontmatter block with the shared delimiter
 * contract (`frontmatterHeaderPattern`) and parse it as a YAML mapping.
 * Strict callers report the thrown error; lenient callers catch it.
 * @returns `undefined` when the document has no opening block.
 * @throws When the block is not valid YAML or is not a mapping.
 */
function readFrontmatter(text: string): Frontmatter | undefined {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    return undefined
  }
  return {
    meta: parseMetadata(match.groups?.frontmatter ?? ""),
    body: text.slice(match[0].length),
  }
}

/**
 * Describe a {@link readFrontmatter} failure: only a YAML parser error is
 * reported as invalid YAML, while valid YAML that is not a mapping (an empty or
 * comment-only block, a list) keeps its own message.
 */
function frontmatterFailure(error: unknown): string {
  if (error instanceof PlanError) {
    return errorMessage(error)
  }
  return `frontmatter is not valid YAML: ${errorMessage(error)}`
}

function parseMetadata(text: string): Record<string, unknown> {
  const value: unknown = parseYaml(text)
  if (!isPlainRecord(value)) {
    throw new PlanError("frontmatter must be a mapping")
  }
  return value
}

/**
 * One top-level frontmatter entry for `key` inside a frontmatter block's text:
 * the key in any YAML spelling (bare, single- or double-quoted) at column 0,
 * plus the value's indented continuation lines (a block scalar, nested mapping
 * or flow continuation), with interior blank lines only before a later indented
 * line, so a multi-line value is one span and the next column-0 key or comment
 * is never part of it. The span starts at a line start and ends at a line end.
 * @param flags RegExp flags; they must include `m` so `^` and `$` anchor lines.
 */
function frontmatterKeyPattern(key: string, flags: string): RegExp {
  const literal = RegExp.escape(key)
  return new RegExp(
    `^(?:"${literal}"|'${literal}'|${literal})[ \\t]*:.*(?:(?:\\r?\\n[ \\t]*)*\\r?\\n[ \\t]+\\S.*)*$`,
    flags,
  )
}

/**
 * Return Markdown with trusted top-level frontmatter keys replaced or appended.
 * Values are already-serialized YAML scalars; every byte outside the updated
 * keys (including `$` sequences in commands) is preserved and no file is written.
 * @throws {PlanError} When the text has no opening frontmatter block.
 */
function withFrontmatter(text: string, updates: Record<string, string>): string {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    throw new PlanError("missing frontmatter")
  }
  // The opening delimiter decides the line ending, so a CRLF record never gains bare LF lines.
  let eol: "\r\n" | "\n"
  if (match[0].startsWith("---\r\n")) {
    eol = "\r\n"
  } else {
    eol = "\n"
  }
  // An immediately closed block (`---` then `---`) leaves the group unset: its first key opens it.
  let frontmatter = match.groups?.frontmatter
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}: ${value}`
    // Any YAML spelling of the key, with its whole multi-line value, is replaced by the canonical bare line.
    const pattern = frontmatterKeyPattern(key, "mu")
    if (frontmatter === undefined) {
      frontmatter = line
    } else if (pattern.test(frontmatter)) {
      // A replacer function keeps `$` in the serialized value literal.
      frontmatter = frontmatter.replace(pattern, () => line)
    } else {
      frontmatter = `${frontmatter}${eol}${line}`
    }
  }
  if (frontmatter === undefined) {
    return text
  }
  // Splice by position: String.replace would expand `$&`, `$'` or `$$` inside the block.
  return `---${eol}${frontmatter}${eol}---${eol}${text.slice(match[0].length)}`
}

/**
 * {@link withFrontmatter} for a document that may have no frontmatter block yet:
 * a block-less document first gains an immediately closed block (`---` then
 * `---`) in `eol`, which the first update opens. The single way the host adds
 * a block, so every writer produces the bytes integrity masking expects.
 * @param eol The document's own line ending; a block-less document carries no
 *   delimiter to read it from, so the caller supplies it.
 * @returns The text unchanged when it has no block and there is nothing to add.
 */
function withFrontmatterBlock(
  text: string,
  updates: Record<string, string>,
  eol: "\r\n" | "\n",
): string {
  if (frontmatterHeaderPattern.test(text)) {
    return withFrontmatter(text, updates)
  }
  if (Object.keys(updates).length === 0) {
    return text
  }
  return withFrontmatter(`---${eol}---${eol}${text}`, updates)
}

/**
 * The frontmatter updates recording a task as landed, for {@link withFrontmatter}:
 * `status: done` and its landing commit as a quoted `merged_as` scalar.
 */
function landedTaskUpdates(landingOid: string): Record<string, string> {
  return { status: "done", [MERGED_AS_KEY]: JSON.stringify(landingOid) }
}

/**
 * Directory name of a run's integration checkout under `wt/`, beside the task
 * checkouts named by task id; a task may therefore never use this id.
 */
const INTEGRATION_CHECKOUT_NAME = "plan"

export type { Frontmatter }
export {
  frontmatterFailure,
  frontmatterKeyPattern,
  INTEGRATION_CHECKOUT_NAME,
  landedTaskUpdates,
  PlanError,
  readFrontmatter,
  withFrontmatter,
  withFrontmatterBlock,
}
