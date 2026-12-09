import { lineBreakPattern } from "./patterns.ts"
import { PLAN_ARCHITECTURE_DOCUMENT } from "./planPaths.ts"
import { withoutQuotedData } from "./quotedData.ts"
import type { Task } from "./types.ts"

const INVARIANT_ROW_PATTERN = /^\|\s*(?<id>INV-\d+)\s*\|/gmu
const INVARIANT_REFERENCE_PATTERN = /INV-\d+/gu
/** A fence opener: its marker character and run length decide which line may close it. */
const FENCE_OPEN_PATTERN = /^[ \t]*(?<marker>`{3,}|~{3,})/u
/** A fence closer: a bare marker run with nothing but trailing blanks. */
const FENCE_CLOSE_PATTERN = /^[ \t]*(?<marker>`{3,}|~{3,})[ \t]*$/u
const H2_HEADING_PATTERN = /^##(?!#)/u
const STEPS_HEADING_PATTERN = /^(?:[-*][ \t]+)?\*\*Steps:\*\*/mu
const SECTION_BOUNDARY_PATTERN = /^(?:#|(?:[-*][ \t]+)?\*\*[^*\n]+:\*\*)/mu
const NUMBERED_STEP_PATTERN = /^\d+\.\s/gmu
const WORD_CHARACTER_PATTERN = /[\p{L}\p{N}_]/u
const REQUIRED_ARCHITECTURE_SECTIONS = ["Invariants", "State", "Untrusted inputs"]

/**
 * Markdown lines outside fenced code blocks, so examples cannot satisfy
 * structural checks. A fence closes only at a bare run of its own marker
 * character at least as long as the opener, so a shorter, mixed or
 * info-string fence inside it stays fenced content. Indentation is tolerated
 * because fences under numbered steps and nested list items are indented.
 */
function proseLines(markdown: string): string[] {
  let opener: string | undefined
  return markdown.split(lineBreakPattern).filter((line) => {
    if (opener === undefined) {
      opener = FENCE_OPEN_PATTERN.exec(line)?.groups?.marker
      return opener === undefined
    }
    const closer = FENCE_CLOSE_PATTERN.exec(line)?.groups?.marker
    if (closer !== undefined && closer[0] === opener[0] && closer.length >= opener.length) {
      opener = undefined
    }
    return false
  })
}

/** Markdown with fenced code removed, so fenced examples neither satisfy nor end structural sections. */
function proseText(markdown: string): string {
  return proseLines(markdown).join("\n")
}

/** The H2 heading's own name, or `undefined` for any other line. */
function h2Name(line: string): string | undefined {
  if (H2_HEADING_PATTERN.test(line)) {
    return line.slice(2).trim()
  }
  return undefined
}

/** Whether an H2 heading names the section, optionally followed by a non-word qualifier. */
function namesSection(heading: string | undefined, section: string): boolean {
  if (heading === undefined || !heading.startsWith(section)) {
    return false
  }
  const next = heading.charAt(section.length)
  return next === "" || !WORD_CHARACTER_PATTERN.test(next)
}

function invariantIds(architecture: string): Set<string> {
  const ids = new Set<string>()
  let inside = false
  for (const line of proseLines(architecture)) {
    const heading = h2Name(line)
    if (heading !== undefined) {
      inside = namesSection(heading, "Invariants")
    } else if (inside) {
      for (const match of line.matchAll(INVARIANT_ROW_PATTERN)) {
        ids.add(match[1])
      }
    }
  }
  return ids
}

function architectureIssues(architecture: string): string[] {
  const headings = proseLines(architecture).map(h2Name)
  return REQUIRED_ARCHITECTURE_SECTIONS.filter(
    (section) => !headings.some((heading) => namesSection(heading, section)),
  ).map((section) => `${PLAN_ARCHITECTURE_DOCUMENT} is missing the '## ${section}' declaration`)
}

function invariantReferences(text: string): string[] {
  return [...text.matchAll(INVARIANT_REFERENCE_PATTERN)].map((match) => match[0])
}

/**
 * The invariant closure of a plan: every declared invariant is proved by a task's Done when, and no
 * task cites one that is not declared. A task cites what its own words cite: text inside a framed
 * quotation is data written elsewhere, and cites nothing.
 */
function validateInvariantClosure(tasks: Task[], declared: Set<string>): string[] {
  const issues: string[] = []
  for (const id of declared) {
    if (!tasks.some((task) => invariantReferences(task.doneWhen).includes(id))) {
      issues.push(`invariant '${id}' is declared but no task's Done when proves it`)
    }
  }
  for (const task of tasks) {
    const references = new Set(invariantReferences(withoutQuotedData(task.body)))
    for (const reference of references) {
      if (!declared.has(reference)) {
        issues.push(
          `task '${task.id}' cites '${reference}' which ${PLAN_ARCHITECTURE_DOCUMENT} does not declare`,
        )
      }
    }
  }
  return issues
}

/**
 * The text of a task's `**Steps:**` section, up to the next heading or bold
 * section label. Callers pass {@link proseText} so a fenced `# comment` cannot
 * end the section early.
 */
function stepsSection(body: string): string | undefined {
  const start = STEPS_HEADING_PATTERN.exec(body)
  if (!start) {
    return undefined
  }
  const rest = body.slice(start.index + start[0].length)
  const end = rest.search(SECTION_BOUNDARY_PATTERN)
  if (end === -1) {
    return rest
  }
  return rest.slice(0, end)
}

/**
 * The `**Steps:**` section of a task body's prose and its numbered step count,
 * the one count both the ordered-steps contract and the grain limit use;
 * `section` is `undefined` when the packet has no Steps section.
 */
function orderedSteps(prose: string): { section: string | undefined; count: number } {
  const section = stepsSection(prose)
  let choice8: number
  if (section === undefined) {
    choice8 = 0
  } else {
    choice8 = [...section.matchAll(NUMBERED_STEP_PATTERN)].length
  }
  return {
    section,
    count: choice8,
  }
}

export { architectureIssues, invariantIds, orderedSteps, proseText, validateInvariantClosure }
