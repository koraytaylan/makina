/** A unified diff read as Git writes it: its files, each with the lines before its first hunk and its hunks. */

/** The line that starts a file's part of a diff. */
const FILE_START = "diff --git "
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(?<start>\d+)(?:,(?<count>\d+))? @@/u
const REMOVED_FILE = /^--- (?<name>.*)$/u
const ADDED_FILE = /^\+\+\+ (?<name>.*)$/u
const NO_FILE = "/dev/null"

/** The lines that name a renamed file's old name and a renamed or copied file's new one, with no prefix before either. */
const RENAMED_FROM = /^rename from (?<name>.*)$/u
const MOVED_TO = /^(?:rename|copy) to (?<name>.*)$/u

/** What Git writes before a file's old name and before its new one. */
const OLD_PREFIX = "a/"
const NEW_PREFIX = "b/"

/** What Git writes after a name that holds a space, so the name's end can be told. */
const NAME_END = "\t"

/** A name in Git's C-style quoting, which a name with a quote, a backslash or a byte outside printable ASCII gets. */
const QUOTED_NAME = /^"(?<inner>.*)"$/su

/** One part of a C-quoted name: a run of octal escapes, which are bytes of UTF-8 text, one other escape, or plain text. */
const QUOTED_PART = /(?<octal>(?:\\[0-3][0-7]{2})+)|\\(?<letter>[abtnvfr"\\])|(?<plain>[^"\\]+)/gu

/** The character each letter of a C-style escape stands for. */
const C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
}

/** The base of an octal escape's digits. */
const OCTAL = 8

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
  /**
   * The file the hunks change: its new name, or its old name when the change deleted it, as the file is named and
   * not as Git quoted it. Absent when the header names none, or a name that cannot be read.
   */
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

/** The text a run of octal escapes stands for, or undefined when its bytes are not UTF-8. */
function octalText(escapes: string): string | undefined {
  const bytes = Buffer.from(
    escapes
      .split("\\")
      .filter(Boolean)
      .map((digits) => Number.parseInt(digits, OCTAL)),
  )
  const text = bytes.toString("utf8")
  // Bytes that are not UTF-8 decode to replacement characters, which do not encode back to them.
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    return undefined
  }
  return text
}

/** The name a C-quoted `quoted` stands for, or undefined when it is not what Git's quoting writes. */
function unquotedName(quoted: string): string | undefined {
  const inner = QUOTED_NAME.exec(quoted)?.groups?.inner
  if (inner === undefined) {
    return undefined
  }
  let name = ""
  let read = 0
  for (const part of inner.matchAll(QUOTED_PART)) {
    const { octal, letter, plain } = part.groups ?? {}
    let text: string | undefined = plain
    if (octal !== undefined) {
      text = octalText(octal)
    } else if (letter !== undefined) {
      text = C_ESCAPES[letter]
    }
    if (part.index !== read || text === undefined) {
      return undefined
    }
    name += text
    read += part[0].length
  }
  if (read !== inner.length) {
    return undefined
  }
  return name
}

/** The file `written` names, as Git writes a name after `prefix`, or undefined when its quoting cannot be read. */
function readName(written: string, prefix: string): string | undefined {
  let name: string | undefined = written
  if (written.startsWith('"')) {
    name = unquotedName(written)
  }
  if (name?.startsWith(prefix)) {
    return name.slice(prefix.length)
  }
  return name
}

/**
 * The file the last header line matching `pattern` names, without the `prefix` Git writes before it: undefined when
 * the header has no such line or it names no file, and null when its name cannot be read.
 */
function namedFile(
  header: readonly string[],
  pattern: RegExp,
  prefix: string,
): string | null | undefined {
  let name = header
    .map((line) => pattern.exec(line)?.groups?.name)
    .findLast((found) => found !== undefined)
  if (name?.endsWith(NAME_END)) {
    name = name.slice(0, -NAME_END.length)
  }
  if (name === undefined || name === NO_FILE) {
    return undefined
  }
  return readName(name, prefix) ?? null
}

/**
 * The one name a part's `diff --git` line gives both sides of a file, which Git writes for every change but a rename
 * or a copy. The sides are equally long then, so the space between them is the middle one, whatever the name holds.
 * Undefined when the header has no such line, its sides name different files or a name cannot be read.
 */
function sharedName(header: readonly string[]): string | undefined {
  const sides = header.find((line) => line.startsWith(FILE_START))?.slice(FILE_START.length)
  if (sides === undefined) {
    return undefined
  }
  const middle = (sides.length - 1) / 2
  const old = readName(sides.slice(0, middle), OLD_PREFIX)
  if (sides[middle] !== " " || old !== readName(sides.slice(middle + 1), NEW_PREFIX)) {
    return undefined
  }
  return old
}

/**
 * The files `file` changes as a whole, with no hunk to say where: the name a rename took the file from and, when the
 * part has no hunk (a mode change, a binary file, an empty file, a rename or copy of unchanged content), the file
 * itself. Each is the file's name, or undefined when the diff does not give it readably.
 */
function wholeFileChanges({ header, hunks }: DiffFile): (string | undefined)[] {
  const changes: (string | null | undefined)[] = []
  const from = namedFile(header, RENAMED_FROM, "")
  if (from !== undefined) {
    changes.push(from)
  }
  if (hunks.length === 0) {
    changes.push(namedFile(header, MOVED_TO, "") ?? sharedName(header))
  }
  return changes.map((name) => name ?? undefined)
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
    let path = namedFile(read.header, ADDED_FILE, NEW_PREFIX)
    if (path === undefined) {
      path = namedFile(read.header, REMOVED_FILE, OLD_PREFIX)
    }
    if (typeof path === "string") {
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
export { diffFiles, diffFileText, wholeFileChanges }
