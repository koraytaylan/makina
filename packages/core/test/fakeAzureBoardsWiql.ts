/**
 * The WIQL queries the loopback Azure Boards of `fakeAzureBoards.ts` evaluates: exactly the shape the
 * work source (`packages/core/src/sourceAzure.ts`) emits, `SELECT [System.Id] FROM WorkItems WHERE <clause>
 * AND ... ORDER BY [System.CreatedDate] ASC`, with the clauses `[F] = @project`, `[F] = 'text'`,
 * `[F] NOT IN ('a','b')` and `[F] CONTAINS 'text'`. Any other text is refused, so a test fails loudly when
 * the source starts to emit a clause the fake does not know.
 *
 * The fake is looser than the source on purpose, as Azure is: `CONTAINS` on tags matches a part of the
 * tags text, and an account matches by sign-in name or display name.
 */
import {
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_CREATED_DATE_KEY,
  SYSTEM_ID_KEY,
  SYSTEM_ITERATION_PATH_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_TEAM_PROJECT_KEY,
} from "../src/externalKeys.ts"
import type { FakeWorkItem } from "./fakeAzureBoardsState.ts"

type Condition =
  | { readonly kind: "equals"; readonly field: string; readonly value: string | typeof PROJECT }
  | { readonly kind: "notIn"; readonly field: string; readonly values: readonly string[] }
  | { readonly kind: "contains"; readonly field: string; readonly value: string }

/** The macro that names the project the request is made under. */
const PROJECT = Symbol("project")
/** The fields a clause may name. */
const CLAUSE_FIELDS: ReadonlySet<string> = new Set([
  SYSTEM_TEAM_PROJECT_KEY,
  SYSTEM_STATE_KEY,
  SYSTEM_TAGS_KEY,
  SYSTEM_ASSIGNED_TO_KEY,
  SYSTEM_ITERATION_PATH_KEY,
])
const TOKEN =
  /\s*(?:(?<field>\[[^\]]+\])|'(?<text>(?:[^']|'')*)'|(?<macro>@[A-Za-z]+)|(?<word>[A-Za-z]+)|(?<mark>[=(),]))/uy
/** How much of an unread query a refusal quotes. */
const EXCERPT_WIDTH = 30
/** The account of an assignee written as `Display Name <unique@name>`. */
const ANGLE_ACCOUNT = /<(?<account>[^<>]+)>\s*$/u
const TRAILING_SPACE = /^\s*$/u
const FIELD_BRACKETS = /^\[|\]$/gu
const DOUBLED_QUOTE = /''/gu

/** One token of the query: its kind and its text. */
interface Token {
  readonly kind: "field" | "text" | "macro" | "word" | "mark"
  readonly text: string
}

function tokens(query: string): Token[] {
  const found: Token[] = []
  let position = 0
  while (position < query.length) {
    TOKEN.lastIndex = position
    const match = TOKEN.exec(query)
    if (match === null) {
      if (TRAILING_SPACE.test(query.slice(position))) {
        break
      }
      throw new Error(
        `the fake does not read WIQL at: ${query.slice(position, position + EXCERPT_WIDTH)}`,
      )
    }
    position = TOKEN.lastIndex
    const groups = match.groups ?? {}
    for (const kind of ["field", "text", "macro", "word", "mark"] as const) {
      const text = groups[kind]
      if (text !== undefined) {
        found.push({ kind, text })
      }
    }
  }
  return found
}

/** A reader over the tokens that refuses any token it did not expect. */
function readerOf(list: readonly Token[]) {
  let position = 0
  return {
    done: (): boolean => position >= list.length,
    /** Whether the next token is of `kind`, and a word or mark of `text` when that is given. */
    peek: (kind: Token["kind"], text?: string): boolean => {
      const token = list[position]
      return (
        token?.kind === kind &&
        (text === undefined || token.text.toUpperCase() === text.toUpperCase())
      )
    },
    next: (kind: Token["kind"], text?: string): string => {
      const token = list[position]
      const wanted = text?.toUpperCase()
      if (token?.kind !== kind || (wanted !== undefined && token.text.toUpperCase() !== wanted)) {
        throw new Error(`the fake expected ${text ?? kind} at token ${position}`)
      }
      position += 1
      return token.text
    },
  }
}

type Reader = ReturnType<typeof readerOf>

function literal(reader: Reader): string {
  return reader.next("text").replace(DOUBLED_QUOTE, () => "'")
}

function fieldOf(reader: Reader): string {
  const field = reader.next("field").replace(FIELD_BRACKETS, () => "")
  if (!CLAUSE_FIELDS.has(field)) {
    throw new Error(`the fake does not filter on ${field}`)
  }
  return field
}

function condition(reader: Reader): Condition {
  const field = fieldOf(reader)
  if (reader.peek("word", "CONTAINS")) {
    reader.next("word", "CONTAINS")
    return { kind: "contains", field, value: literal(reader) }
  }
  if (reader.peek("word", "NOT")) {
    reader.next("word", "NOT")
    reader.next("word", "IN")
    reader.next("mark", "(")
    const values = [literal(reader)]
    while (reader.peek("mark", ",")) {
      reader.next("mark", ",")
      values.push(literal(reader))
    }
    reader.next("mark", ")")
    return { kind: "notIn", field, values }
  }
  reader.next("mark", "=")
  if (reader.peek("macro")) {
    reader.next("macro", "@project")
    return { kind: "equals", field, value: PROJECT }
  }
  return { kind: "equals", field, value: literal(reader) }
}

/** The clauses of `query`, which must be exactly the source's shape. */
function parseWiql(query: string): readonly Condition[] {
  const reader = readerOf(tokens(query))
  reader.next("word", "SELECT")
  if (reader.next("field") !== `[${SYSTEM_ID_KEY}]`) {
    throw new Error("the fake selects only [System.Id]")
  }
  reader.next("word", "FROM")
  reader.next("word", "WorkItems")
  reader.next("word", "WHERE")
  const conditions = [condition(reader)]
  while (reader.peek("word", "AND")) {
    reader.next("word", "AND")
    conditions.push(condition(reader))
  }
  reader.next("word", "ORDER")
  reader.next("word", "BY")
  if (reader.next("field") !== `[${SYSTEM_CREATED_DATE_KEY}]`) {
    throw new Error("the fake orders only by [System.CreatedDate]")
  }
  reader.next("word", "ASC")
  if (!reader.done()) {
    throw new Error("the fake found text after the ordering")
  }
  return conditions
}

/** The texts a field of `item` is compared as; the account of an assignee is both of its names. */
function candidates(item: FakeWorkItem, field: string): readonly string[] {
  switch (field) {
    case SYSTEM_TEAM_PROJECT_KEY:
      return [item.teamProject]
    case SYSTEM_STATE_KEY:
      return [item.state]
    case SYSTEM_ITERATION_PATH_KEY:
      return [item.iterationPath]
    case SYSTEM_TAGS_KEY:
      return [item.tags.join("; ")]
    default:
      if (item.assignedTo === undefined) {
        return []
      }
      if (typeof item.assignedTo === "string") {
        const account = ANGLE_ACCOUNT.exec(item.assignedTo)?.groups?.account
        if (account === undefined) {
          return [item.assignedTo]
        }
        return [item.assignedTo, account]
      }
      return [item.assignedTo.uniqueName, item.assignedTo.displayName]
  }
}

function sameText(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase()
}

function holds(item: FakeWorkItem, project: string, wanted: Condition): boolean {
  const values = candidates(item, wanted.field)
  if (wanted.kind === "equals") {
    let expected = project
    if (wanted.value !== PROJECT) {
      expected = wanted.value
    }
    return values.some((value) => sameText(value, expected))
  }
  if (wanted.kind === "notIn") {
    return !values.some((value) => wanted.values.some((state) => sameText(value, state)))
  }
  if (wanted.field !== SYSTEM_TAGS_KEY) {
    throw new Error("the fake reads CONTAINS only on tags")
  }
  return values.some((value) => value.toLowerCase().includes(wanted.value.toLowerCase()))
}

/** The items of `items` (in creation order) that `query` selects under `project`. */
function wiqlMatches(
  query: string,
  project: string,
  items: readonly FakeWorkItem[],
): readonly FakeWorkItem[] {
  const conditions = parseWiql(query)
  return items.filter((item) => conditions.every((wanted) => holds(item, project, wanted)))
}

export { wiqlMatches }
