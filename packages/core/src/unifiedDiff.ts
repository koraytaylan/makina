/** A unified diff read as Git writes it: its files, each with the lines before its first hunk and its hunks. */

/** The line that starts a file's part of a diff. */
const FILE_START = "diff --git "
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(?<start>\d+)(?:,(?<count>\d+))? @@/u
const REMOVED_FILE = /^--- (?:a\/)?(?<path>.*)$/u
const ADDED_FILE = /^\+\+\+ (?:b\/)?(?<path>.*)$/u
const NO_FILE = "/dev/null"

/** One hunk: its `@@` line, the lines under it, and the new-side line it starts at with the lines it covers there. */
interface DiffHunk {
  header: string
  body: string[]
  newStart: number
  newCount: number
}

/** One file's part of a diff. */
interface DiffFile {
  /** The lines before the file's first hunk. */
  header: string[]
  /** The file the hunks change: its new name, or its old name when the change deleted it. */
  path?: string
  hunks: DiffHunk[]
}

/** The hunk a `@@` line opens, or undefined when `line` is not one. */
function openedHunk(line: string): DiffHunk | undefined {
  const range = HUNK_HEADER.exec(line)?.groups
  if (range === undefined) {
    return undefined
  }
  return {
    header: line,
    body: [],
    newStart: Number(range.start),
    newCount: Number(range.count ?? 1),
  }
}

/** The name the last header line matching `pattern` gives, unless it names no file. */
function namedFile(header: readonly string[], pattern: RegExp): string | undefined {
  const name = header
    .map((line) => pattern.exec(line)?.groups?.path)
    .findLast((found) => found !== undefined)
  if (name === NO_FILE) {
    return undefined
  }
  return name
}

/**
 * The files of `diff`. A file's names are read only from the lines before its first hunk, so a changed line that
 * itself begins with `--- ` or `+++ ` stays a line of its hunk.
 */
function diffFiles(diff: string): DiffFile[] {
  if (diff === "") {
    return []
  }
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  for (const line of diff.split("\n")) {
    if (file === undefined || line.startsWith(FILE_START)) {
      file = { header: [], hunks: [] }
      files.push(file)
      hunk = undefined
    }
    const opened = openedHunk(line)
    if (opened !== undefined) {
      hunk = opened
      file.hunks.push(hunk)
    } else if (hunk === undefined) {
      file.header.push(line)
    } else {
      hunk.body.push(line)
    }
  }
  for (const read of files) {
    const path = namedFile(read.header, ADDED_FILE) ?? namedFile(read.header, REMOVED_FILE)
    if (path !== undefined) {
      read.path = path
    }
  }
  return files
}

/** The text of `file` with only `hunks` of its hunks, as the diff wrote them. */
function diffFileText(file: DiffFile, hunks: readonly DiffHunk[] = file.hunks): string {
  return [...file.header, ...hunks.flatMap((hunk) => [hunk.header, ...hunk.body])].join("\n")
}

export type { DiffFile, DiffHunk }
export { diffFiles, diffFileText }
