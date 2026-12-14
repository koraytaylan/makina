/** The edit of a factory.toml's `[source]` table: what it writes, what it keeps and what it refuses. */
import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { MAX_SOURCE_LABELS } from "../src/configIssueFilter.ts"
import {
  editedSource,
  MAX_SOURCE_TEXT_CHARACTERS,
  missingServiceTable,
} from "../src/configSourceEdit.ts"
import { errorMessage } from "../src/errorMessage.ts"

const JIRA_TABLE = [
  "[jira]",
  'site = "https://example.atlassian.net"',
  'email_env = "JIRA_EMAIL"',
  'token_env = "JIRA_TOKEN"',
]
const GITHUB_TABLE = ["[github]", 'token_env = "GITHUB_TOKEN"', 'repository = "acme/widgets"']
const JIRA_SOURCE = {
  kind: "jira",
  approve: "manual",
  jql: "project = ABC AND labels = makina",
} as const

function lines(...text: string[]): string {
  return `${text.join("\n")}\n`
}

/** The message an edit of `text` with `source` is refused with, or an empty text when it is made. */
function refusal(text: string, source: unknown): string {
  try {
    editedSource(text, source)
  } catch (error) {
    return errorMessage(error)
  }
  return ""
}

test("a file without a source gains the table at its end, after one blank line", () => {
  const text = lines('base_branch = "main"', "", ...JIRA_TABLE)
  const edited = editedSource(text, { ...JIRA_SOURCE, started: "Start", done: "Done" })
  expect(edited.text).toBe(
    lines(
      'base_branch = "main"',
      "",
      ...JIRA_TABLE,
      "",
      "[source]",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC AND labels = makina"',
      'started = "Start"',
      'done = "Done"',
    ),
  )
  expect(edited.config.source).toEqual({
    kind: "jira",
    approve: "manual",
    jql: "project = ABC AND labels = makina",
    started: "Start",
    done: "Done",
  })
  expect(edited.config).toEqual(parseFactoryConfig(edited.text))
})

test("an empty file becomes the table alone", () => {
  expect(editedSource("", { kind: "plans", title: "billing" }).text).toBe(
    lines("[source]", 'kind = "plans"', 'title = "billing"'),
  )
})

test("an existing table is replaced whole, and everything around it is kept as written", () => {
  const text = [
    "# the factory",
    'base_branch = "main"   # where plans land',
    "",
    ...GITHUB_TABLE,
    "",
    "[source] # what the watch takes",
    'kind = "github"',
    'approve = "automatic"',
    'labels = ["old"]',
    'title = "left behind"',
    "",
    "",
    ...JIRA_TABLE,
    "[caps]",
    "review_rounds = 3",
    "",
  ].join("\r\n")
  const edited = editedSource(text, JIRA_SOURCE)
  expect(edited.text).toBe(
    [
      "# the factory",
      'base_branch = "main"   # where plans land',
      "",
      ...GITHUB_TABLE,
      "",
      "[source] # what the watch takes",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC AND labels = makina"',
      "",
      "",
      ...JIRA_TABLE,
      "[caps]",
      "review_rounds = 3",
      "",
    ].join("\r\n"),
  )
  expect(edited.config.source).toEqual(JIRA_SOURCE)
  expect(edited.config.github).toEqual(parseFactoryConfig(text).github)
})

test("a table at the end of the file keeps the file's final line break", () => {
  const text = lines(...GITHUB_TABLE, "[source]", 'kind = "plans"')
  const source = { kind: "github", approve: "manual", labels: ["makina", 'a "quoted" one'] }
  const edited = editedSource(text, source)
  expect(edited.text).toBe(
    lines(
      ...GITHUB_TABLE,
      "[source]",
      'kind = "github"',
      'approve = "manual"',
      'labels = ["makina", "a \\"quoted\\" one"]',
    ),
  )
  expect(edited.config.source).toMatchObject({ labels: ["makina", 'a "quoted" one'] })
})

test("an edit that asks for what the file already says changes no byte", () => {
  const text = lines(
    ...JIRA_TABLE,
    "",
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC AND labels = makina"',
  )
  expect(editedSource(text, JIRA_SOURCE).text).toBe(text)
})

test("a query with quotes and a backslash is written so that it reads back exactly", () => {
  const jql = String.raw`project = "My Project" AND summary ~ "a\\b" AND labels in ('x', "y")`
  const edited = editedSource(lines(...JIRA_TABLE), { ...JIRA_SOURCE, jql })
  expect(edited.config.source).toMatchObject({ jql })
})

test.each([
  ["a source that is not an object", "jira", "source must be an object"],
  [
    "no kind",
    { approve: "manual" },
    "source.kind is required: 'plans', 'github', 'gitlab', 'azure' or 'jira'",
  ],
  [
    "a setting no source takes",
    { ...JIRA_SOURCE, site: "https://elsewhere.example" },
    "unknown source setting 'site'; a source takes kind, approve, jql, started, done, labels, assignee, milestone, title",
  ],
  [
    "a value that is not text",
    { ...JIRA_SOURCE, jql: ["a"] },
    "source.jql must be text that is not blank",
  ],
  [
    "a blank value",
    { ...JIRA_SOURCE, started: "  " },
    "source.started must be text that is not blank",
  ],
  [
    "a line break in a value",
    { ...JIRA_SOURCE, jql: 'project = ABC\n[jira]\nsite = "https://elsewhere.example"' },
    "source.jql must be one line of text without control characters, such as a tab or a line break",
  ],
  [
    "a value past the bound",
    { ...JIRA_SOURCE, jql: "x".repeat(MAX_SOURCE_TEXT_CHARACTERS + 1) },
    `source.jql must be at most ${MAX_SOURCE_TEXT_CHARACTERS} characters`,
  ],
  [
    "labels that are not a list",
    { kind: "github", approve: "manual", labels: "makina" },
    `source.labels must be a list of at most ${MAX_SOURCE_LABELS} labels`,
  ],
  [
    "more labels than the bound",
    {
      kind: "github",
      approve: "manual",
      labels: Array.from({ length: MAX_SOURCE_LABELS + 1 }, () => "l"),
    },
    `source.labels must be a list of at most ${MAX_SOURCE_LABELS} labels`,
  ],
  [
    "a label that is not text",
    { kind: "github", approve: "manual", labels: ["makina", true] },
    "source.labels[1] must be text that is not blank",
  ],
])("%s is refused before the file is read", (_name, source, message) => {
  expect(refusal(lines(...JIRA_TABLE, ...GITHUB_TABLE), source)).toBe(message)
})

test.each([
  ["a kind no source has", { kind: "trello", approve: "manual" }, "source.kind must be"],
  [
    "a tracker source without an approval mode",
    { kind: "jira", jql: "project = ABC" },
    "source.approve must be 'manual' or 'automatic' and has no default",
  ],
  [
    "a Jira source without a query",
    { kind: "jira", approve: "manual" },
    "source.jql is required when source.kind is 'jira'",
  ],
  ["a setting of another kind", { ...JIRA_SOURCE, labels: ["makina"] }, "labels"],
  [
    "an issue source that selects by title alone",
    { kind: "github", approve: "manual", labels: [], title: "x" },
    "source.labels may be empty only beside source.assignee or source.milestone",
  ],
  ["plans with an approval mode", { kind: "plans", approve: "manual" }, "approve"],
  [
    "a source whose service has no table",
    { kind: "gitlab", approve: "manual", labels: ["makina"] },
    "source.kind 'gitlab' needs a [gitlab] table",
  ],
])("%s is refused as the settings file would refuse it", (_name, source, message) => {
  const refused = refusal(lines(...JIRA_TABLE, ...GITHUB_TABLE), source)
  expect(refused).toStartWith("factory.toml: ")
  expect(refused).toContain(message)
})

test.each([
  ["an inline table", 'source = { kind = "plans" }'],
  ["dotted keys", 'source.kind = "plans"'],
])("a source written as %s is refused rather than rewritten", (_name, declaration) => {
  expect(refusal(lines(declaration, ...JIRA_TABLE), JIRA_SOURCE)).toBe(
    "Write the source as a [source] table in .makina/factory.toml before changing it here.",
  )
})

test("a table the edit cannot replace whole is refused, and a file that is not TOML fails as it reads", () => {
  const nested = lines(...JIRA_TABLE, "[source]", 'kind = "plans"', "[source.extra]", "x = 1")
  expect(refusal(nested, JIRA_SOURCE)).toStartWith("factory.toml: ")
  const multiline = lines(
    ...JIRA_TABLE,
    "[source]",
    'kind = "plans"',
    'title = """',
    "[not a table]",
    '"""',
  )
  expect(refusal(multiline, JIRA_SOURCE)).toBe("")
  const unclosed = lines(
    ...JIRA_TABLE,
    "[source]",
    'kind = "plans"',
    'title = """',
    "[not a table]",
  )
  expect(refusal(unclosed, JIRA_SOURCE)).not.toBe("")
  expect(refusal("not = [toml", JIRA_SOURCE)).not.toBe("")
})

test("the service table a source needs is named when the file lacks it, and only then", () => {
  const withJira = lines(...JIRA_TABLE)
  expect(missingServiceTable("", JIRA_SOURCE)).toBe("jira")
  expect(missingServiceTable(withJira, JIRA_SOURCE)).toBeUndefined()
  expect(missingServiceTable(withJira, { kind: "github" })).toBe("github")
  expect(missingServiceTable(withJira, { kind: "gitlab" })).toBe("gitlab")
  expect(missingServiceTable("", { kind: "plans" })).toBeUndefined()
  expect(missingServiceTable("", { kind: "trello" })).toBeUndefined()
  expect(missingServiceTable("", "jira")).toBeUndefined()
})
